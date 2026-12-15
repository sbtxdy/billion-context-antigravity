import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyRetrieve,
  buildStoredPlaceholder,
  buildStructuredPreview,
  buildSymbolOutline,
  createContentStore,
  createInitialState,
  DEFAULT_CCR_CONFIG,
  DEFAULT_OUTLINE_MAX_CHARS,
  DEFAULT_OUTLINE_MAX_TOKENS,
  defaultConfig,
  defaultCountTokens,
  extractSourceLines,
  extractSymbolEntries,
  isStoredPlaceholderText,
  parseStoredPlaceholder,
  restoreStoredPlaceholderText,
  storeLargeResults,
  type CoreMessage,
} from "../src/index.js";
import { assignRefs } from "../src/refs.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hasUnpairedSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function numberLines(
  lines: readonly string[],
  startLine: number,
  style: "colon" | "pipe" | "box" | "arrow" | "tab",
  header?: string,
): string {
  const out: string[] = [];
  if (header) out.push(header);
  for (let i = 0; i < lines.length; i++) {
    const n = startLine + i;
    const text = lines[i]!;
    if (style === "colon") out.push(`${n}: ${text}`);
    else if (style === "pipe") out.push(`${String(n).padStart(4)} | ${text}`);
    else if (style === "box") out.push(`${String(n).padStart(4)} │ ${text}`);
    else if (style === "arrow") out.push(`${String(n).padStart(4)}→${text}`);
    else out.push(`${String(n).padStart(4)}\t${text}`);
  }
  return out.join("\n");
}

test("TS/JS/TSX outline extracts interfaces, types, enums, classes, methods, functions, exported consts and ignores comments/strings/regexes", () => {
  const secretToken = ["sk", "test", "secretValue9876543210"].join("-");
  const lines = [
    'import { createHash } from "node:crypto";',
    "/* Block comment with fake declarations:",
    "export function fakeInBlockComment() {}",
    "export class FakeBlockClass {}",
    "*/",
    "// export function fakeInLineComment() {}",
    `export const API_SECRET = "${secretToken}";`,
    "export type Mode = 'fast' | 'safe';",
    "export enum EngineState {",
    "  Idle = 0,",
    "  Running = 1,",
    "}",
    "export interface EngineConfig {",
    "  mode: Mode;",
    "  retries: number;",
    "}",
    "export const PATTERN_WITH_BRACE = /(?<!\\\\)\"err\":\\s*\\{/;",
    "const templateExample = `",
    "export function fakeInTemplateLiteral() {}",
    "  ${JSON.stringify({ nested: true })}",
    "export class FakeAfterInterpolation {}",
    "`;",
    "export const identity = <T>(val: T): T => val;",
    "export function buildEngine(",
    "  name: string,",
    "  options: Partial<EngineConfig> = {},",
    "  extra?: {",
    "    timeoutMs?: number;",
    "  },",
    "): Engine {",
    "  const localHelper = () => 1;",
    "  return new Engine(name, options, extra, localHelper);",
    "}",
    "export class Engine {",
    "  private count = 0;",
    "  constructor(private readonly name: string) {",
    "    this.count = 1;",
    "  }",
    "  get total(): number {",
    "    return this.count;",
    "  }",
    "  async #runInternal(limit: number): Promise<number> {",
    "    if (limit > 0) {",
    "      for (let i = 0; i < limit; i++) this.count++;",
    "    }",
    "    return this.count;",
    "  }",
    "  execute = async (x: number): Promise<number> => {",
    "    return this.#runInternal(x);",
    "  };",
    "}",
  ];
  const text = lines.join("\n");
  const res = buildSymbolOutline(text);
  assert.ok(res, "TS source must produce a symbol outline");
  assert.equal(res.language, "ts");
  assert.equal(res.usedExplicitLineNumbers, false);

  const byName = new Map(res.symbols.map((s) => [s.parent ? `${s.parent}.${s.name}` : s.name, s]));
  assert.equal(byName.get("API_SECRET")?.kind, "const");
  assert.equal(byName.get("API_SECRET")?.startLine, 7);
  assert.equal(byName.get("Mode")?.kind, "type");
  assert.equal(byName.get("Mode")?.startLine, 8);
  assert.equal(byName.get("EngineState")?.kind, "enum");
  assert.equal(byName.get("EngineState")?.startLine, 9);
  assert.equal(byName.get("EngineState")?.endLine, 12);
  assert.equal(byName.get("EngineConfig")?.kind, "interface");
  assert.equal(byName.get("EngineConfig")?.startLine, 13);
  assert.equal(byName.get("EngineConfig")?.endLine, 16);
  assert.equal(byName.get("identity")?.kind, "fn");
  assert.equal(byName.get("identity")?.startLine, 23);
  assert.equal(byName.get("buildEngine")?.kind, "fn");
  assert.equal(byName.get("buildEngine")?.startLine, 24);
  assert.equal(byName.get("buildEngine")?.endLine, 33);
  assert.equal(byName.get("Engine")?.kind, "class");
  assert.equal(byName.get("Engine")?.startLine, 34);
  assert.equal(byName.get("Engine")?.endLine, 51);
  assert.equal(byName.get("Engine.constructor")?.kind, "method");
  assert.equal(byName.get("Engine.constructor")?.startLine, 36);
  assert.equal(byName.get("Engine.constructor")?.endLine, 38);
  assert.equal(byName.get("Engine.total")?.kind, "method");
  assert.equal(byName.get("Engine.#runInternal")?.kind, "method");
  assert.equal(byName.get("Engine.execute")?.kind, "method");

  // Fake symbols, control keywords, local helpers, and secret RHS must never appear
  assert.ok(!res.outline.includes("fakeInBlockComment"), res.outline);
  assert.ok(!res.outline.includes("FakeBlockClass"), res.outline);
  assert.ok(!res.outline.includes("fakeInLineComment"), res.outline);
  assert.ok(!res.outline.includes("fakeInTemplateLiteral"), res.outline);
  assert.ok(!res.outline.includes("FakeAfterInterpolation"), res.outline);
  assert.ok(!res.outline.includes("localHelper"), res.outline);
  assert.ok(!res.outline.includes(secretToken), "secret value must never leak into outline");
  assert.ok(res.outline.includes("L24-33 fn buildEngine"), res.outline);
  assert.ok(res.outline.includes("  L36-38 .constructor"), res.outline);
});

test("multi-language extraction: Python, Rust, Go, PowerShell, C/C++/C#/Java", () => {
  // 1. Python (with docstrings, comments, nested class methods, and line-numbered gutter)
  const pyLines = [
    "from typing import Optional",
    '"""',
    "def fake_in_docstring():",
    "    pass",
    '"""',
    "DEFAULT_TIMEOUT = 30",
    "class WorkerPool:",
    "    def __init__(self, size: int) -> None:",
    "        self.size = size",
    "",
    "    async def dispatch(self, job: str) -> Optional[str]:",
    "        def _inner_local():",
    "            return job",
    "        return _inner_local()",
    "",
    "# def fake_commented():",
    "def create_pool(size: int) -> WorkerPool:",
    "    '''",
    "    class FakeSingleQuoteDoc:",
    "        pass",
    "    '''",
    "    return WorkerPool(size)",
    "",
    "def shutdown_pool(pool: WorkerPool) -> None:",
    "    pool.size = 0",
  ];
  const pyNumbered = numberLines(pyLines, 200, "colon", "Showing lines 200-224 of 500");
  const pyOut = buildSymbolOutline(pyNumbered);
  assert.ok(pyOut, "Python numbered source must produce outline");
  assert.equal(pyOut.language, "python");
  assert.equal(pyOut.usedExplicitLineNumbers, true);
  assert.ok(pyOut.outline.includes("L205 const DEFAULT_TIMEOUT"), pyOut.outline);
  assert.ok(pyOut.outline.includes("L206-213 class WorkerPool"), pyOut.outline);
  assert.ok(pyOut.outline.includes("  L207-208 .__init__"), pyOut.outline);
  assert.ok(pyOut.outline.includes("  L210-213 .dispatch"), pyOut.outline);
  assert.ok(pyOut.outline.includes("L216-221 fn create_pool"), pyOut.outline);
  assert.ok(pyOut.outline.includes("L223-224 fn shutdown_pool"), pyOut.outline);
  assert.ok(!pyOut.outline.includes("fake_in_docstring"));
  assert.ok(!pyOut.outline.includes("fake_commented"));
  assert.ok(!pyOut.outline.includes("FakeSingleQuoteDoc"));
  assert.ok(!pyOut.outline.includes("_inner_local"));

  // 2. Rust (lifetimes, nested block comments, raw strings, trait/impl/generics)
  const rustLines = [
    "use std::fmt::Display;",
    "/* outer /* inner pub fn fake_nested() {} */ pub fn fake_outer() {} */",
    "pub const MAX_BATCH: usize = 64;",
    "pub enum Mode { Fast, Exact }",
    "pub struct Cache<'a, T> {",
    "    pub label: &'a str,",
    "    items: Vec<T>,",
    "}",
    "pub trait Store {",
    "    fn get(&self, key: &str) -> Option<&str>;",
    "}",
    "impl<'a, T: Into<String>> Cache<'a, T> {",
    "    pub fn new(label: &'a str) -> Self {",
    '        let raw = r#"',
    "        pub fn fake_in_raw() {}",
    '        "#;',
    "        let _ = raw;",
    "        Self { label, items: Vec::new() }",
    "    }",
    "    pub fn len(&self) -> usize {",
    "        self.items.len()",
    "    }",
    "}",
    "pub fn boot_cache<'a>(name: &'a str) -> Cache<'a, String> {",
    "    Cache::new(name)",
    "}",
  ];
  const rustBoxed = numberLines(rustLines, 50, "box");
  const rustOut = buildSymbolOutline(rustBoxed);
  assert.ok(rustOut, "Rust agyrs boxed source must produce outline");
  assert.equal(rustOut.language, "rust");
  assert.equal(rustOut.usedExplicitLineNumbers, true);
  assert.ok(rustOut.outline.includes("L52 const MAX_BATCH"), rustOut.outline);
  assert.ok(rustOut.outline.includes("L53 enum Mode"), rustOut.outline);
  assert.ok(rustOut.outline.includes("L54-57 struct Cache"), rustOut.outline);
  assert.ok(rustOut.outline.includes("L58-60 trait Store"), rustOut.outline);
  assert.ok(rustOut.outline.includes("  L59 .get"), rustOut.outline);
  assert.ok(rustOut.outline.includes("L61-72 impl Cache"), rustOut.outline);
  assert.ok(rustOut.outline.includes("  L62-68 .new"), rustOut.outline);
  assert.ok(rustOut.outline.includes("  L69-71 .len"), rustOut.outline);
  assert.ok(rustOut.outline.includes("L73-75 fn boot_cache"), rustOut.outline);
  assert.ok(!rustOut.outline.includes("fake_nested"));
  assert.ok(!rustOut.outline.includes("fake_outer"));
  assert.ok(!rustOut.outline.includes("fake_in_raw"));

  // 3. Go (struct, interface, receiver methods, const block, raw backtick)
  const goLines = [
    "package proxy",
    'import "context"',
    "const (",
    "    MaxRetries = 5",
    "    DefaultPort = 8787",
    ")",
    "type Runner interface {",
    "    Run(ctx context.Context) error",
    "}",
    "type Server struct {",
    "    addr string",
    "}",
    "func NewServer(addr string) *Server {",
    "    raw := `",
    "func FakeInBacktick() {}",
    "`",
    "    _ = raw",
    "    return &Server{addr: addr}",
    "}",
    "func (s *Server) Start(ctx context.Context) error {",
    "    if ctx.Err() != nil {",
    "        return ctx.Err()",
    "    }",
    "    return nil",
    "}",
    "func (s *Server) Stop() {",
    '    s.addr = ""',
    "}",
    "func (s *Server) Addr() string {",
    "    return s.addr",
    "}",
  ];
  const goPiped = numberLines(goLines, 310, "pipe");
  const goOut = buildSymbolOutline(goPiped);
  assert.ok(goOut, "Go piped source must produce outline");
  assert.equal(goOut.language, "go");
  assert.equal(goOut.usedExplicitLineNumbers, true);
  assert.ok(goOut.outline.includes("L313 const MaxRetries"), goOut.outline);
  assert.ok(goOut.outline.includes("L314 const DefaultPort"), goOut.outline);
  assert.ok(goOut.outline.includes("L316-318 interface Runner"), goOut.outline);
  assert.ok(goOut.outline.includes("L319-321 struct Server"), goOut.outline);
  assert.ok(goOut.outline.includes("L322-328 fn NewServer"), goOut.outline);
  assert.ok(goOut.outline.includes("L329-334 method Server.Start"), goOut.outline);
  assert.ok(goOut.outline.includes("L335-337 method Server.Stop"), goOut.outline);
  assert.ok(goOut.outline.includes("L338-340 method Server.Addr"), goOut.outline);
  assert.ok(!goOut.outline.includes("FakeInBacktick"));

  // 4. PowerShell (Verb-Noun functions, class/methods, <# #>, here-strings)
  const psLines = [
    "#Requires -Version 7.0",
    "<#",
    "function Fake-InBlockComment {",
    "    Write-Host 'this block comment must be ignored completely'",
    "}",
    "#>",
    "param([int]$Port = 8787, [string]$BindHost = '127.0.0.1')",
    "enum ProxyMode {",
    "    Normal",
    "    Supervised",
    "}",
    "class WatchdogState {",
    "    [int]$Retries",
    "    WatchdogState([int]$r) {",
    "        $this.Retries = $r",
    "    }",
    "    [bool] CanRestart() {",
    "        return $this.Retries -lt 5",
    "    }",
    "}",
    "function Test-ProxyPort {",
    "    param([int]$TargetPort, [string]$TargetHost = '127.0.0.1')",
    '    $doc = @"',
    "function Fake-InHereString { Write-Host 'ignored' }",
    '"@',
    "    if ($TargetPort -gt 0 -and $TargetHost -eq '127.0.0.1') { return $true }",
    "    return $false",
    "}",
    "Function Invoke-ProxyShutdown {",
    "    param([string]$Reason = 'manual-graceful-drain', [int]$TimeoutSeconds = 25)",
    "    if ($TimeoutSeconds -le 0) { return 'immediate' }",
    "    return $Reason",
    "}",
  ];
  const psOut = buildSymbolOutline(psLines.join("\n"));
  assert.ok(psOut, "PowerShell source must produce outline");
  assert.equal(psOut.language, "powershell");
  assert.ok(psOut.outline.includes("L8-11 enum ProxyMode"), psOut.outline);
  assert.ok(psOut.outline.includes("L12-20 class WatchdogState"), psOut.outline);
  assert.ok(psOut.outline.includes("  L14-16 .WatchdogState"), psOut.outline);
  assert.ok(psOut.outline.includes("  L17-19 .CanRestart"), psOut.outline);
  assert.ok(psOut.outline.includes("L21-28 fn Test-ProxyPort"), psOut.outline);
  assert.ok(psOut.outline.includes("L29-33 fn Invoke-ProxyShutdown"), psOut.outline);
  assert.ok(!psOut.outline.includes("Fake-InBlockComment"));
  assert.ok(!psOut.outline.includes("Fake-InHereString"));

  // 5. C / C++ / C# / Java (namespaces, classes, attributes, Allman braces, Class::method)
  const cppLines = [
    "#include <vector>",
    "#include <string>",
    "namespace engine {",
    "enum class Status { Ok, Fail, Retry };",
    "struct Metrics {",
    "    int processed_count;",
    "    int failed_count;",
    "};",
    "class Worker {",
    "public:",
    "    Worker(int limit) : limit_(limit) {",
    "        int cap = 1'000'000;",
    "        (void)cap;",
    "    }",
    "    int run(int n) const;",
    "private:",
    "    int limit_;",
    "};",
    'const char* sample = R"raw(',
    "int fake_in_cpp_raw() { return 0; } // must be ignored by outline scanner",
    ')raw";',
    "int Worker::run(int n) const",
    "{",
    "    int scaled = n * 2;",
    "    return scaled + limit_;",
    "}",
    "static int compute_total(int first_value, int second_value)",
    "{",
    "    return first_value + second_value;",
    "}",
    "}",
  ];
  const cppOut = buildSymbolOutline(cppLines.join("\n"));
  assert.ok(cppOut, "C++ source must produce outline");
  assert.equal(cppOut.language, "clike");
  assert.ok(cppOut.outline.includes("L3-31 namespace engine"), cppOut.outline);
  assert.ok(cppOut.outline.includes("L4 enum engine.Status"), cppOut.outline);
  assert.ok(cppOut.outline.includes("L5-8 struct engine.Metrics"), cppOut.outline);
  assert.ok(cppOut.outline.includes("L9-18 class engine.Worker"), cppOut.outline);
  assert.ok(cppOut.outline.includes("  L11-14 .Worker"), cppOut.outline);
  assert.ok(cppOut.outline.includes("L22-26 .run") || cppOut.outline.includes("L22-26 method Worker.run"), cppOut.outline);
  assert.equal(cppOut.symbols.find((s) => s.name === "run")?.parent, "Worker");
  assert.ok(cppOut.outline.includes("L27-30 fn compute_total"), cppOut.outline);
  assert.ok(!cppOut.outline.includes("fake_in_cpp_raw"));

  // C# attributes must not be mistaken for methods
  const csharpLines = [
    "using System;",
    "using System.Threading.Tasks;",
    "namespace Api.Controllers {",
    "  public interface IHealthService {",
    "    Task<bool> CheckUpstreamHealthAsync(string endpoint);",
    "  }",
    "  public class HealthController {",
    "    public static readonly int MAX_RETRIES = 3;",
    '    [HttpGet("/health")]',
    "    public async Task<string> GetHealthAsync() {",
    '      return await Task.FromResult("ok-status");',
    "    }",
    "    [Authorize]",
    "    public void ResetState(string reason) {",
    "      Console.WriteLine(MAX_RETRIES + reason.Length);",
    "    }",
    "  }",
    "}",
    "// trailing padding comment line 1 to exceed short-file threshold cleanly",
    "// trailing padding comment line 2 to exceed short-file threshold cleanly",
  ];
  const csOut = buildSymbolOutline(csharpLines.join("\n"));
  assert.ok(csOut, "C# source must produce outline");
  assert.equal(csOut.language, "clike");
  assert.ok(csOut.outline.includes("class Api.Controllers.HealthController"), csOut.outline);
  assert.ok(csOut.outline.includes("L10-12 .GetHealthAsync"), csOut.outline);
  assert.ok(csOut.outline.includes("L14-16 .ResetState"), csOut.outline);
  assert.ok(!csOut.outline.includes("HttpGet"), "C# attribute must not be emitted as method");
  assert.ok(!csOut.outline.includes("Authorize"), "C# attribute must not be emitted as method");

  // Java class + @Override + text block """..."""
  const javaLines = [
    "package com.example.proxy;",
    "import java.util.List;",
    "public class RequestRouter {",
    "  public static final int DEFAULT_LIMIT = 64;",
    "  @Override",
    "  public String toString() {",
    '    String doc = """',
    "    public void fakeInJavaTextBlock() { System.out.println(\"ignored\"); }",
    '    """;',
    '    return "RequestRouter:" + doc.length();',
    "  }",
    "  public int routeAll(List<String> items) {",
    "    int total = 0;",
    "    for (String item : items) {",
    "      total += item.length();",
    "    }",
    "    return total;",
    "  }",
    "  public boolean acceptsBatch(int batchSize) {",
    "    return batchSize > 0 && batchSize <= DEFAULT_LIMIT;",
    "  }",
    "}",
    "// trailing Java padding comment line 1 to exceed minimum source length",
    "// trailing Java padding comment line 2 to exceed minimum source length",
  ];
  const javaOut = buildSymbolOutline(javaLines.join("\n"));
  assert.ok(javaOut, "Java source must produce outline");
  assert.equal(javaOut.language, "clike");
  assert.ok(javaOut.outline.includes("L3-22 class RequestRouter"), javaOut.outline);
  assert.ok(javaOut.outline.includes("L4 const RequestRouter.DEFAULT_LIMIT"), javaOut.outline);
  assert.ok(javaOut.outline.includes("L6-11 .toString"), javaOut.outline);
  assert.ok(javaOut.outline.includes("L12-18 .routeAll"), javaOut.outline);
  assert.ok(javaOut.outline.includes("L19-21 .acceptsBatch"), javaOut.outline);
  assert.ok(!javaOut.outline.includes("fakeInJavaTextBlock"));
  assert.ok(!javaOut.outline.includes("Override"));
});

test("extractSourceLines preserves multi-slice gaps and rejects numeric-key object literals", () => {
  // Multi-slice agyrs output with gap between L115 and L420
  const multiSlice = [
    "=== src/engine.ts:100-115 ===",
    " 100 │ export function sliceOne(x: number): number {",
    " 101 │   const y = x + 1;",
    " 102 │   // slice truncated before closing brace",
    "---",
    "=== src/engine.ts:420-438 ===",
    ...Array.from({ length: 18 }, (_, i) => {
      const n = 420 + i;
      if (i === 0) return ` ${n} │ export function sliceTwo(v: string): number {`;
      if (i === 16) return ` ${n} │   return v.length;`;
      if (i === 17) return ` ${n} │ }`;
      return ` ${n} │   const step${i} = ${i};`;
    }),
  ].join("\n");
  const res = buildSymbolOutline(multiSlice, { minChars: 200, minLines: 10 });
  assert.ok(res);
  assert.equal(res.usedExplicitLineNumbers, true);
  const s1 = res.symbols.find((s) => s.name === "sliceOne");
  const s2 = res.symbols.find((s) => s.name === "sliceTwo");
  assert.equal(s1?.startLine, 100);
  assert.equal(s1?.endLine, undefined, "unclosed sliceOne must not span across slice gap");
  assert.equal(s2?.startLine, 420);
  assert.equal(s2?.endLine, 437);

  // Numeric-key JS object literal must NOT be mistaken for a line-numbered gutter
  const numericObj = [
    "export const STATUS_LABELS = {",
    '  1: "init",',
    '  2: "ready",',
    '  3: "busy",',
    '  4: "done",',
    '  5: "failed",',
    "};",
    "export function labelOf(code: number): string {",
    "  return STATUS_LABELS[code] ?? 'unknown';",
    "}",
  ];
  const ext = extractSourceLines(numericObj);
  assert.equal(ext.usedExplicitLineNumbers, false);
  assert.equal(ext.lines[0]!.lineNo, 1);
  assert.equal(ext.lines[7]!.lineNo, 8);
});

test("non-source blobs (JSON, diff, logs, markdown, prose, short/minified files) are skipped cleanly", () => {
  // 1. JSON
  const jsonBlob = JSON.stringify(
    {
      function: "not-code",
      class: "StillJson",
      items: Array.from({ length: 40 }, (_, i) => ({ id: i, type: "record", value: "x".repeat(20) })),
    },
    null,
    2,
  );
  assert.equal(buildSymbolOutline(jsonBlob), null);
  assert.equal(buildStructuredPreview(jsonBlob, { toolName: "read_file", kind: "file read" }).tier, "json");

  // 2. Unified diff
  const diffBlob = [
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,4 +1,24 @@",
    ...Array.from({ length: 30 }, (_, i) => `+export function diffFn${i}() { return ${i}; }`),
  ].join("\n");
  assert.equal(buildSymbolOutline(diffBlob), null);
  assert.equal(buildStructuredPreview(diffBlob, { toolName: "read_file", kind: "file read" }).tier, "diff");

  // 3. Log file read via read_file must NOT get a bogus symbol outline
  const logBlob = Array.from(
    { length: 60 },
    (_, i) => `2026-12-15T10:00:${String(i % 60).padStart(2, "0")}Z INFO [worker] function step_${i} finished in ${i}ms`,
  ).join("\n");
  assert.equal(buildSymbolOutline(logBlob), null);
  const logReadPrev = buildStructuredPreview(logBlob, { toolName: "read_file", kind: "file read" });
  assert.ok(!logReadPrev.preview.includes("symbol outline ("), logReadPrev.preview);

  // 4. Markdown doc with fenced TS block read via read_file must NOT get polluted
  const mdBlob = [
    "# Proxy Architecture Guide",
    "",
    "This document explains how the local proxy handles requests cleanly and safely across sessions.",
    "",
    "## Usage Example",
    "",
    "See [configuration](bili-antigravity.json) for threshold details and tuning notes.",
    "",
    "```ts",
    "export function demoInMarkdownFence() {",
    "  return true;",
    "}",
    "```",
    "",
    "## Rollback Procedure",
    ...Array.from({ length: 20 }, (_, i) => `Step ${i + 1} verifies that local state remains consistent across restarts without errors.`),
  ].join("\n");
  assert.equal(buildSymbolOutline(mdBlob), null);
  const mdReadPrev = buildStructuredPreview(mdBlob, { toolName: "read_file", kind: "file read" });
  assert.ok(!mdReadPrev.preview.includes("symbol outline ("), mdReadPrev.preview);

  // 5. Plain Chinese/English prose
  const proseBlob = Array.from(
    { length: 35 },
    (_, i) => `第${i + 1}段：这是一段普通的中文说明文档，用来测试纯文本段落不会被误判为源代码符号大纲。`,
  ).join("\n");
  assert.equal(buildSymbolOutline(proseBlob), null);

  // 6. Short source file (fits in base preview) & single-line minified JS
  const shortCode = [
    "export function alpha() { return 1; }",
    "export function beta() { return 2; }",
    "export class Gamma {}",
  ].join("\n");
  assert.equal(buildSymbolOutline(shortCode), null);
  const shortPrev = buildStructuredPreview(shortCode, { toolName: "read_file", kind: "file read" });
  assert.ok(!shortPrev.preview.includes("symbol outline ("));

  const minified = "export function a(){return 1;}".repeat(200);
  assert.equal(buildSymbolOutline(minified), null);
});

test("strict char/token cap, graceful truncation, const overflow prioritization, marker sanitization, and CCR round-trip", () => {
  // Constants-heavy file with 40 exported consts followed by 12 exported functions
  const lines: string[] = ['import { ok } from "./ok.js";'];
  for (let i = 0; i < 40; i++) {
    lines.push(`export const FLAG_${String(i).padStart(2, "0")} = ${i};`);
  }
  for (let i = 0; i < 12; i++) {
    lines.push(`export function criticalHandler_${i}(input: string): boolean {`);
    lines.push(`  return ok(input) && input.length > ${i};`);
    lines.push("}");
  }
  const src = lines.join("\n");
  const out = buildSymbolOutline(src);
  assert.ok(out);
  assert.equal(out.truncated, true);
  assert.equal(out.totalSymbols, 52);
  assert.ok(out.outline.length <= DEFAULT_OUTLINE_MAX_CHARS, `len ${out.outline.length} > ${DEFAULT_OUTLINE_MAX_CHARS}`);
  const tok = defaultCountTokens(out.outline);
  assert.ok(tok <= DEFAULT_OUTLINE_MAX_TOKENS, `tokens ${tok} > ${DEFAULT_OUTLINE_MAX_TOKENS}`);
  assert.ok(tok >= 100 && tok <= 300, `expected compact ~150-300 tok range, got ${tok}`);

  const remMatch = /\.\.\. \(\+(\d+) more symbols\)$/.exec(out.outline);
  assert.ok(remMatch, `missing truncation footer:\n${out.outline}`);
  assert.equal(out.shownSymbols + Number(remMatch[1]), out.totalSymbols);
  // Exported functions at the bottom of the file must survive overflow past 40 consts!
  assert.ok(out.outline.includes("fn criticalHandler_0"), out.outline);
  assert.ok(out.outline.includes("fn criticalHandler_11"), out.outline);

  // CCR storeLargeResults + buildStoredPlaceholder + applyRetrieve line-range round-trip
  const msgs: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: "read handler" },
    {
      id: "c1",
      role: "assistant",
      contentType: "tool-call",
      toolName: "read_file",
      toolCallId: "call_read",
      text: JSON.stringify({ Path: "src/handlers.ts", StartLine: 1, EndLine: lines.length }),
    },
    {
      id: "r1",
      role: "tool",
      contentType: "tool-result",
      toolName: "read_file",
      toolCallId: "call_read",
      text: src + "\n// [acp-stored #m99999] marker mention\n" + "// pad\n".repeat(120),
    },
  ];
  const base = createInitialState();
  const state = { ...base, messageRefs: assignRefs(msgs, { existing: base.messageRefs }).map };
  const cfg = defaultConfig(100_000, {
    ccr: { ...DEFAULT_CCR_CONFIG, enabled: true, minToolTokens: 300, previewMode: "structured" },
  });
  const stored = storeLargeResults({
    messages: msgs,
    state,
    store: createContentStore(),
    config: cfg,
    countTokens: defaultCountTokens,
  });
  assert.equal(stored.storedCount, 1);
  const stub = stored.messages[2]!.text!;
  assert.equal(isStoredPlaceholderText(stub), true);
  assert.ok(stub.includes("   │ symbol outline (ts, 52 symbols"), stub);
  assert.ok(stub.includes("fn criticalHandler_11"), stub);
  const parsed = parseStoredPlaceholder(stub);
  assert.ok(parsed);

  // Re-projection on raw retransmission is byte-identical
  const reprojected = restoreStoredPlaceholderText(
    parsed.ref,
    stored.store.byRef[parsed.ref]!,
    "acp_retrieve",
    msgs[1]!.text,
    DEFAULT_CCR_CONFIG.maxHeadChars,
  );
  assert.equal(reprojected, stub);

  // Line range reported in outline retrieves the exact function via applyRetrieve
  const handlerMatch = /L(\d+)-(\d+) fn criticalHandler_11/.exec(stub);
  assert.ok(handlerMatch, stub);
  const retrieved = applyRetrieve({
    store: stored.store,
    ref: parsed.ref,
    lineStart: Number(handlerMatch[1]),
    lineEnd: Number(handlerMatch[2]),
  });
  assert.equal(retrieved.ok, true);
  if (retrieved.ok) {
    assert.ok(retrieved.text.includes("export function criticalHandler_11("), retrieved.text);
    assert.ok(retrieved.text.includes("return ok(input)"), retrieved.text);
  }

  // includeOutline: false disables appended outline
  const noOutline = buildStructuredPreview(src, {
    toolName: "read_file",
    kind: "file read",
    includeOutline: false,
  });
  assert.ok(!noOutline.preview.includes("symbol outline ("));

  // Placeholder wrapper stays valid even with multi-line outline
  const wrapped = buildStoredPlaceholder({
    ref: "m00003",
    kind: "file read",
    tokens: 3000,
    head: "import",
    lines: lines.length,
    preview: buildStructuredPreview(src, { toolName: "read_file", kind: "file read" }).preview,
    previewTier: "code",
    retrieveToolName: "acp_retrieve",
  });
  assert.equal(isStoredPlaceholderText(wrapped), true);
});

test("PBT: symbol outline line numbers, caps, surrogate safety, comment suppression, and determinism hold across random gutters & offsets", () => {
  const SEED = 0x44f00d21;
  const rng = mulberry32(SEED);
  const styles = ["raw", "colon", "pipe", "box", "arrow", "tab"] as const;

  for (let iter = 0; iter < 50; iter++) {
    const style = styles[iter % styles.length]!;
    const startOffset = style === "raw" ? 1 : 1 + Math.floor(rng() * 2500);
    const fnCount = 4 + Math.floor(rng() * 30);
    const maxChars = 220 + Math.floor(rng() * 780);
    const maxTokens = 80 + Math.floor(rng() * 190);

    const rawLines: string[] = [
      'import { core } from "./core.js";',
      "/* fake block comment:",
      "export function fakeCommentedOut() { return 0; }",
      "*/",
      "const tpl = `",
      "export function fakeTemplateFn() { return 0; }",
      "🚀📦 中文测试",
      "`;",
    ];
    const expectedLineByFn = new Map<string, { start: number; end: number }>();

    for (let k = 0; k < fnCount; k++) {
      const fnName = `op_${iter}_${k}`;
      const start = startOffset + rawLines.length;
      rawLines.push(`export function ${fnName}(x: number): number {`);
      const bodyLines = 1 + Math.floor(rng() * 3);
      for (let b = 0; b < bodyLines; b++) {
        rawLines.push(`  const v${b} = core(x + ${b}); // 🚀 comment`);
      }
      rawLines.push("  return v0;");
      const end = startOffset + rawLines.length;
      rawLines.push("}");
      expectedLineByFn.set(fnName, { start, end });
    }

    const payload =
      style === "raw"
        ? rawLines.join("\n")
        : numberLines(
            rawLines,
            startOffset,
            style,
            iter % 2 === 0 ? `Showing lines ${startOffset}-${startOffset + rawLines.length - 1} of 5000` : undefined,
          );

    const a = buildSymbolOutline(payload, { maxChars, maxTokens });
    const b = buildSymbolOutline(payload, { maxChars, maxTokens });
    assert.deepEqual(a, b, `seed=${SEED} iter=${iter}: non-deterministic outline`);
    assert.ok(a, `seed=${SEED} iter=${iter}: expected outline for ${fnCount} fns`);
    assert.equal(hasUnpairedSurrogate(a.outline), false, `seed=${SEED} iter=${iter}: unpaired surrogate`);
    assert.ok(a.outline.length <= maxChars, `seed=${SEED} iter=${iter}: length ${a.outline.length} > ${maxChars}`);
    assert.ok(
      defaultCountTokens(a.outline) <= maxTokens,
      `seed=${SEED} iter=${iter}: tokens ${defaultCountTokens(a.outline)} > ${maxTokens}`,
    );
    assert.ok(!a.outline.includes("fakeCommentedOut"), `seed=${SEED} iter=${iter}: leaked block-comment symbol`);
    assert.ok(!a.outline.includes("fakeTemplateFn"), `seed=${SEED} iter=${iter}: leaked template symbol`);

    // Verify exact line numbers on every extracted function
    const extracted = extractSymbolEntries(payload);
    for (const [fnName, span] of expectedLineByFn.entries()) {
      const hit = extracted.symbols.find((s) => s.name === fnName);
      assert.ok(hit, `seed=${SEED} iter=${iter}: missing ${fnName}`);
      assert.equal(hit.startLine, span.start, `seed=${SEED} iter=${iter}: wrong startLine for ${fnName}`);
      assert.equal(hit.endLine, span.end, `seed=${SEED} iter=${iter}: wrong endLine for ${fnName}`);
    }
  }
});
