import test from "node:test";
import assert from "node:assert";
import {
  searchBlocks,
  blockDocs,
  messageDocs,
} from "../src/search.js";
import {
  registerSearchAlgorithm,
  listSearchAlgorithms,
} from "../src/search.js";
import { createInitialState } from "../src/state.js";
import type { CompressionState, CompressionBlock } from "../src/types.js";

function makeBlock(overrides: Partial<CompressionBlock>): CompressionBlock {
  return {
    blockId: "b1",
    runId: "r1",
    tier: 1,
    active: true,
    topic: "",
    summary: "",
    directMessageIds: [],
    effectiveMessageIds: [],
    survivedCount: 0,
    createdAt: Date.now(),
    ...overrides,
  };
}

function stateWithBlocks(...blocks: CompressionBlock[]): CompressionState {
  return { ...createInitialState(), blocks };
}

// ─────────────────────────────────────────────────────────────────────────
// Blocks: active + inactive now both searchable
// ─────────────────────────────────────────────────────────────────────────

test("blockDocs: includes BOTH active and inactive blocks", () => {
  const state = stateWithBlocks(
    makeBlock({
      blockId: "b1",
      active: true,
      topic: "active",
      summary: "live content",
    }),
    makeBlock({
      blockId: "b2",
      active: false,
      topic: "archived",
      summary: "old content",
    }),
  );
  const docs = blockDocs(state);
  assert.equal(docs.length, 2);
  assert.ok(docs.some((d) => d.ref === "b1"));
  assert.ok(docs.some((d) => d.ref === "b2"));
});

test("searchBlocks: finds match in active block", () => {
  const docs = blockDocs(
    stateWithBlocks(
      makeBlock({
        blockId: "b1",
        summary: "Auth token refresh",
        topic: "Auth",
      }),
      makeBlock({ blockId: "b2", summary: "database pool", topic: "DB" }),
    ),
  );
  const r = searchBlocks(docs, "auth");
  assert.equal(r.length, 1);
  assert.equal(r[0].ref, "b1");
  assert.equal(r[0].kind, "block");
  assert.ok(r[0].score > 0);
});

test("searchBlocks: finds match in INACTIVE block (the bug fix)", () => {
  const docs = blockDocs(
    stateWithBlocks(
      makeBlock({ blockId: "b1", active: true, summary: "current work" }),
      makeBlock({
        blockId: "b2",
        active: false,
        summary: "old auth token logic",
      }),
    ),
  );
  const r = searchBlocks(docs, "auth");
  assert.equal(r.length, 1);
  assert.equal(r[0].ref, "b2");
});

// ─────────────────────────────────────────────────────────────────────────
// Messages: original text searchable, with role weighting
// ─────────────────────────────────────────────────────────────────────────

test("messageDocs: builds message docs from inputs", () => {
  const docs = messageDocs([
    { ref: "m00100", role: "user", text: "how does auth work", blockId: "b1" },
    {
      ref: "m00200",
      role: "tool",
      text: "auth.ts: 401 handler",
      blockId: "b1",
    },
  ]);
  assert.equal(docs.length, 2);
  assert.equal(docs[0].kind, "message");
  assert.equal(docs[0].role, "user");
  assert.equal(docs[0].blockId, "b1");
});

test("searchBlocks: searches messages by original text", () => {
  const docs = messageDocs([
    {
      ref: "m00100",
      role: "user",
      text: "implement jwt refresh endpoint",
      blockId: "b1",
    },
    {
      ref: "m00200",
      role: "tool",
      text: "postgres connection string",
      blockId: "b2",
    },
  ]);
  const r = searchBlocks(docs, "jwt");
  assert.equal(r.length, 1);
  assert.equal(r[0].ref, "m00100");
  assert.equal(r[0].kind, "message");
  assert.equal(
    r[0].blockId,
    "b1",
    "result carries owning block for decompress",
  );
});

test("searchBlocks: user role outranks tool role at equal text match (role weighting)", () => {
  const docs = messageDocs([
    { ref: "m-tool", role: "tool", text: "match match here", blockId: "b1" },
    { ref: "m-user", role: "user", text: "match match here", blockId: "b1" },
  ]);
  const r = searchBlocks(docs, "match");
  assert.equal(
    r[0].ref,
    "m-user",
    "user (1.5x) beats tool (0.6x) on same content",
  );
  assert.ok(r[0].score > r[1].score);
});

test("searchBlocks: roleWeights option overrides defaults", () => {
  const docs = messageDocs([
    { ref: "m-tool", role: "tool", text: "match match here", blockId: "b1" },
    { ref: "m-user", role: "user", text: "match match here", blockId: "b1" },
  ]);
  // equalize weights → scores tie, order falls back to original
  const r = searchBlocks(docs, "match", {
    roleWeights: { user: 1, tool: 1, assistant: 1, block: 1 },
  });
  assert.ok(Math.abs(r[0].score - r[1].score) < 1e-9);
});

test("searchBlocks: mixed blocks + messages ranked together", () => {
  const docs = [
    ...blockDocs(
      stateWithBlocks(
        makeBlock({
          blockId: "b1",
          summary: "auth token refresh",
          topic: "auth",
        }),
      ),
    ),
    ...messageDocs([
      {
        ref: "m00500",
        role: "assistant",
        text: "auth token refresh detail",
        blockId: "b1",
      },
    ]),
  ];
  const r = searchBlocks(docs, "auth");
  assert.equal(r.length, 2);
  // both should appear; refs preserved
  const refs = r.map((x) => x.ref);
  assert.ok(refs.includes("b1"));
  assert.ok(refs.includes("m00500"));
});

// ─────────────────────────────────────────────────────────────────────────
// Result shape: ref, tokens, preview, decompress hint
// ─────────────────────────────────────────────────────────────────────────

test("searchBlocks: message result includes tokens + blockId (for decompress hint)", () => {
  const docs = messageDocs([
    {
      ref: "m00420",
      role: "user",
      text: "login flow design".padEnd(500, "."),
      blockId: "b7",
      tokens: 150,
    },
  ]);
  const r = searchBlocks(docs, "login");
  assert.equal(r[0].ref, "m00420");
  assert.equal(r[0].blockId, "b7");
  assert.equal(r[0].tokens, 150);
  assert.match(r[0].preview, /login/);
});

test("searchBlocks: preview centers on the matched term", () => {
  const docs = messageDocs([
    {
      ref: "m1",
      role: "assistant",
      text: "padding ".repeat(20) + " NEEDLE found here " + "more ".repeat(20),
      blockId: "b1",
    },
  ]);
  const r = searchBlocks(docs, "NEEDLE", { previewLength: 40 });
  assert.match(r[0].preview, /NEEDLE/);
  assert.ok(!r[0].preview.startsWith("padding padding"));
});

// ─────────────────────────────────────────────────────────────────────────
// Generic behavior + algorithm selection
// ─────────────────────────────────────────────────────────────────────────

test("searchBlocks: empty query returns nothing", () => {
  const docs = blockDocs(stateWithBlocks(makeBlock({ summary: "content" })));
  assert.equal(searchBlocks(docs, "").length, 0);
  assert.equal(searchBlocks(docs, "   ").length, 0);
});

test("searchBlocks: respects limit", () => {
  const docs = blockDocs(
    stateWithBlocks(
      ...Array.from({ length: 20 }, (_, i) =>
        makeBlock({ blockId: `b${i}`, summary: "match match match" }),
      ),
    ),
  );
  assert.equal(searchBlocks(docs, "match", { limit: 5 }).length, 5);
});

test("searchBlocks: sorts by score descending", () => {
  const docs = blockDocs(
    stateWithBlocks(
      makeBlock({ blockId: "b1", summary: "one match" }),
      makeBlock({ blockId: "b2", summary: "match match match match" }),
      makeBlock({ blockId: "b3", summary: "match match" }),
    ),
  );
  const r = searchBlocks(docs, "match");
  assert.equal(r[0].ref, "b2");
  assert.ok(r[0].score >= r[1].score);
});

test("searchBlocks: case insensitive", () => {
  const docs = blockDocs(
    stateWithBlocks(makeBlock({ summary: "Auth Token Refresh" })),
  );
  assert.equal(searchBlocks(docs, "AUTH token").length, 1);
});

test("searchBlocks: algorithm option selects substring", () => {
  const docs = blockDocs(stateWithBlocks(makeBlock({ summary: "auth token" })));
  const substr = searchBlocks(docs, "auth", { algorithm: "substring" });
  assert.ok(substr.length > 0);
  assert.ok(substr[0].score >= 1, "substring score is occurrence count");
});

test("searchBlocks: unknown algorithm returns empty", () => {
  const docs = blockDocs(stateWithBlocks(makeBlock({ summary: "match" })));
  assert.equal(searchBlocks(docs, "match", { algorithm: "nope" }).length, 0);
});

test("listSearchAlgorithms: includes substring builtin", () => {
  const names = listSearchAlgorithms().map((a) => a.name);
  assert.ok(names.includes("substring"));
});

test("registerSearchAlgorithm: custom algorithm usable by name", () => {
  registerSearchAlgorithm({
    name: "test-prefix",
    description: "prefix-only scorer",
    score(docs, query) {
      const q = query.toLowerCase();
      return docs.map((d) => ({
        ref: d.ref,
        score: d.text.toLowerCase().startsWith(q) ? 1 : 0,
      }));
    },
  });
  const docs = messageDocs([
    { ref: "m1", role: "user", text: "prefix match", blockId: "b1" },
    { ref: "m2", role: "user", text: "no prefix here", blockId: "b2" },
  ]);
  const r = searchBlocks(docs, "prefix", { algorithm: "test-prefix" });
  assert.equal(r.length, 1);
  assert.equal(r[0].ref, "m1");
});

test("searchBlocks: CJK query matches CJK content", () => {
  const docs = [
    ...blockDocs(
      stateWithBlocks(
        makeBlock({
          blockId: "b1",
          topic: "用户认证",
          summary: "实现了用户登录认证流程",
        }),
      ),
    ),
    ...messageDocs([
      {
        ref: "m1",
        role: "assistant",
        text: "database postgres pool",
        blockId: "b2",
      },
    ]),
  ];
  const r = searchBlocks(docs, "登录");
  assert.equal(r[0].ref, "b1");
});

test("preview: anchored on FIRST hit term only", () => {
  const text =
    "a".repeat(20) + " cache strategy " + "b".repeat(40) + " redis config";
  const r = searchBlocks(
    messageDocs([{ ref: "m1", role: "assistant", text, blockId: "b1" }]),
    "cache redis",
    { previewLength: 40 },
  );
  const preview = r[0].preview;
  assert.ok(preview.includes("cache"), `preview centers first hit: ${preview}`);
  assert.ok(
    !preview.includes("redis"),
    `second hit term left out of window: ${preview}`,
  );
});

// ─────────────────────────────────────────────────────────────────────────
// bm25-cjk algorithm: unsegmented CJK recall, IDF/length norm, anti-garbage
// ─────────────────────────────────────────────────────────────────────────

test("listSearchAlgorithms: includes bm25-cjk builtin", () => {
  const names = listSearchAlgorithms().map((a) => a.name);
  assert.ok(names.includes("bm25-cjk"));
});

test("bm25-cjk: matches unsegmented CJK phrase where exact substring misses", () => {
  const docs = blockDocs(
    stateWithBlocks(
      makeBlock({
        blockId: "b1",
        topic: "压缩策略",
        summary: "增量压缩会导致缓存前缀失效，需批量边界合并",
      }),
      makeBlock({
        blockId: "b2",
        topic: "无关日志",
        summary: "今天压了一点普通配置修改，未涉及核心逻辑",
      }),
    ),
  );
  assert.equal(
    searchBlocks(docs, "压缩缓存前缀失效", { algorithm: "substring" }).length,
    0,
  );
  const hits = searchBlocks(docs, "压缩缓存前缀失效", { algorithm: "bm25-cjk" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].ref, "b1");
  assert.ok(hits[0].score > 0);
});

test("bm25-cjk: anti-garbage gate returns 0 on unrelated CJK/Latin docs", () => {
  const docs = blockDocs(
    stateWithBlocks(
      makeBlock({
        blockId: "b1",
        summary: "数据库索引维护与连接池参数调整",
      }),
      makeBlock({
        blockId: "b2",
        summary: "ordinary authentication handler cleanup",
      }),
    ),
  );
  assert.equal(
    searchBlocks(docs, "量子纠缠密码本", { algorithm: "bm25-cjk" }).length,
    0,
  );
  assert.equal(
    searchBlocks(docs, "quantum-flux-capacitor", { algorithm: "bm25-cjk" }).length,
    0,
  );
  // Single shared CJK char inside a 3+ char phrase must NOT match
  assert.equal(
    searchBlocks(docs, "数据库不存在", { algorithm: "bm25-cjk" }).length,
    1,
  );
  assert.equal(
    searchBlocks(
      blockDocs(stateWithBlocks(makeBlock({ blockId: "b3", summary: "文件已经存盘" }))),
      "不存在",
      { algorithm: "bm25-cjk" },
    ).length,
    0,
  );
  // 3-char CJK (2 bigrams) relaxes minHits to 1 and ranks 2-bigram exact match above 1-bigram match
  const threeCharHits = searchBlocks(
    blockDocs(
      stateWithBlocks(
        makeBlock({ blockId: "b3-one", summary: "文件已经存在" }),
        makeBlock({ blockId: "b3-two", summary: "文件不存在" }),
      ),
    ),
    "不存在",
    { algorithm: "bm25-cjk" },
  );
  assert.equal(threeCharHits.length, 2);
  assert.equal(threeCharHits[0]!.ref, "b3-two");
  assert.ok(threeCharHits[0]!.score > threeCharHits[1]!.score);
});

test("bm25-cjk: concise rare-term doc outranks noisy verbose doc and works for N=1", () => {
  const docs = blockDocs(
    stateWithBlocks(
      makeBlock({
        blockId: "b-noisy",
        summary: "cache ".repeat(40) + "general overview",
      }),
      makeBlock({
        blockId: "b-concise",
        summary: "vaultwarden-totp cache migration",
      }),
    ),
  );
  const ranked = searchBlocks(docs, "cache vaultwarden-totp", {
    algorithm: "bm25-cjk",
  });
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].ref, "b-concise");

  // Single-document corpus (N = 1) still scores > 0 (#2158 parity)
  const single = searchBlocks(
    blockDocs(
      stateWithBlocks(
        makeBlock({ blockId: "b-only", summary: "unique-marker-2026 recorded" }),
      ),
    ),
    "unique-marker-2026",
    { algorithm: "bm25-cjk" },
  );
  assert.equal(single.length, 1);
  assert.ok(single[0].score > 0);
});

test("bm25-cjk: punctuation and Windows paths do not match unrelated docs via single-char OR terms", () => {
  const docs = blockDocs(
    stateWithBlocks(
      makeBlock({
        blockId: "b-noise",
        summary: "ordinary discussion about database connections and c++ builds in section 1 第一部分 f x",
      }),
      makeBlock({
        blockId: "b-path",
        summary: "failed reading c:\\work\\billion-context\\target.ts during build",
      }),
    ),
  );

  // Drive letters ("d", "c") or single letters inside punctuation must not match unrelated docs.
  assert.equal(
    searchBlocks(docs, "d:\\billion-context\\missing.ts", { algorithm: "bm25-cjk" }).length,
    0,
  );
  assert.equal(
    searchBlocks(docs, "a/missing-only-xyz", { algorithm: "bm25-cjk" }).length,
    0,
  );
  assert.equal(
    searchBlocks(docs, "f(x)", { algorithm: "bm25-cjk" }).length,
    0,
  );
  assert.equal(
    searchBlocks(docs, "第1章", { algorithm: "bm25-cjk" }).length,
    0,
  );
  assert.equal(
    searchBlocks(docs, "α1", { algorithm: "bm25-cjk" }).length,
    0,
  );

  // Matching path still hits cleanly
  const pathHits = searchBlocks(docs, "c:\\work\\billion-context\\target.ts", {
    algorithm: "bm25-cjk",
  });
  assert.equal(pathHits.length, 1);
  assert.equal(pathHits[0].ref, "b-path");
});

test("bm25-cjk: splits camelCase/PascalCase/digit identifiers, stems conservatively, and filters stopwords", () => {
  const docs = blockDocs(
    stateWithBlocks(
      makeBlock({
        blockId: "b-cache",
        summary: "Updated cache ledger and http 2 client retry; previous build failed.",
      }),
      makeBlock({
        blockId: "b-compress",
        summary: "Added compress pipeline metrics and rollbacks.",
      }),
      makeBlock({
        blockId: "b-state",
        summary: "Initial status code and user story snapshot only.",
      }),
      makeBlock({
        blockId: "b-stop",
        summary: "the quick check in this file的测试记录",
      }),
    ),
  );

  // CamelCase / PascalCase / digit splitting before lowercasing
  const camelHits = searchBlocks(docs, "CacheLedger", { algorithm: "bm25-cjk" });
  assert.equal(camelHits.length, 1);
  assert.equal(camelHits[0]!.ref, "b-cache");

  const digitCamelHits = searchBlocks(docs, "http2Client", { algorithm: "bm25-cjk" });
  assert.equal(digitCamelHits.length, 1);
  assert.equal(digitCamelHits[0]!.ref, "b-cache");

  // Conservative English stemming (failing <-> failed, retry <-> retries, compressed <-> compress)
  const stemFail = searchBlocks(docs, "failing", { algorithm: "bm25-cjk" });
  assert.equal(stemFail.length, 1);
  assert.equal(stemFail[0]!.ref, "b-cache");

  const stemRetry = searchBlocks(docs, "retries", { algorithm: "bm25-cjk" });
  assert.equal(stemRetry.length, 1);
  assert.equal(stemRetry[0]!.ref, "b-cache");

  const stemRetried = searchBlocks(docs, "retried", { algorithm: "bm25-cjk" });
  assert.equal(stemRetried.length, 1);
  assert.equal(stemRetried[0]!.ref, "b-cache");

  const stemCompress = searchBlocks(docs, "compressed", { algorithm: "bm25-cjk" });
  assert.equal(stemCompress.length, 1);
  assert.equal(stemCompress[0]!.ref, "b-compress");

  // Must NOT strip bare trailing 'e' (state !-> stat vs status, store !-> stor vs story)
  assert.equal(searchBlocks(docs, "state", { algorithm: "bm25-cjk" }).length, 0);
  assert.equal(searchBlocks(docs, "store", { algorithm: "bm25-cjk" }).length, 0);

  // Stopword gate fix: query with stopwords + rare word must NOT pass unrelated stopword-only docs
  const stopMixed = searchBlocks(docs, "the ledger in 的", { algorithm: "bm25-cjk" });
  assert.equal(stopMixed.length, 1);
  assert.equal(stopMixed[0]!.ref, "b-cache");

  // All-stopword query degrades gracefully instead of returning nothing when stopword exists
  const allStop = searchBlocks(docs, "the in", { algorithm: "bm25-cjk" });
  assert.ok(allStop.some((h) => h.ref === "b-stop"));
});
