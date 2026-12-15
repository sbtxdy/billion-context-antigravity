import test from "node:test";
import assert from "node:assert/strict";
import { statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contextFromRegistry, peekRegistryContext, peekRegistryOutputLimit, providerFromHost, newerFallback, bundledSnapshotLookup, bundledRegistryForTestsOnly, _resetForTest, _setForTest } from "../src/registry.ts";

const SNAPSHOT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/registry-snapshot.json");

test("providerFromHost maps minimax domains", () => {
    assert.equal(providerFromHost("api.minimax.chat"), "minimax");
    assert.equal(providerFromHost("api.minimaxi.com"), "minimax");
    assert.equal(providerFromHost("api.minimax.io"), "minimax");
    assert.equal(providerFromHost("api.deepseek.com"), "deepseek");
});

test("providerFromHost boundary-safe: unrelated hosts do not match", () => {
    assert.equal(providerFromHost("api.minimax.evil.com"), undefined);
    assert.equal(providerFromHost("evil-minimax.chat"), undefined);
});

test("dashscope coding-plan host maps to the alibaba catalog provider (#1434)", () => {
    assert.equal(providerFromHost("coding.dashscope.aliyuncs.com"), "alibaba");
    assert.equal(providerFromHost("evil-coding.dashscope.aliyuncs.com"), undefined);
});

test("comfly relay host is deliberately unmapped so it takes the relay scan (#1434)", () => {
    assert.equal(providerFromHost("ai.comfly.org"), undefined);
});

test("providerFromHost maps Anthropic-on-Vertex hosts, global and location-shaped (#3323)", () => {
    assert.equal(providerFromHost("aiplatform.googleapis.com"), "anthropic");
    // Regional hosts put the location in a PREFIX the "."-delimited suffix scan
    // cannot reach, with a label that itself contains a dash.
    assert.equal(providerFromHost("us-east5-aiplatform.googleapis.com"), "anthropic");
    assert.equal(providerFromHost("europe-west1-aiplatform.googleapis.com"), "anthropic");
    // Multi-region hosts put it in the first label instead.
    assert.equal(providerFromHost("aiplatform.us.rep.googleapis.com"), "anthropic");
    assert.equal(providerFromHost("aiplatform.eu.rep.googleapis.com"), "anthropic");
    // Case-folded like every other host.
    assert.equal(providerFromHost("AIPLATFORM.GOOGLEAPIS.COM"), "anthropic");
    // Boundary discipline: a host that merely ends in the Vertex domain, or one
    // whose location label is empty, stays unmapped rather than guessed. Note
    // what is deliberately NOT a boundary case: the location label is arbitrary
    // (`evil-aiplatform.googleapis.com` is location "evil"), so the prefix shape
    // cannot reject a bogus label — that rejection belongs to the launcher's
    // location guard (VERTEX_LOCATION_RE in src/vertex.ts), which is where a
    // label is interpolated into a hostname. This map is advisory only.
    assert.equal(providerFromHost("aiplatform.googleapis.com.evil.com"), undefined);
    assert.equal(providerFromHost("-aiplatform.googleapis.com"), undefined);
    assert.equal(providerFromHost("aiplatform..rep.googleapis.com"), undefined);
    assert.equal(providerFromHost("aiplatform.googleapis.com.evil"), undefined);
});

test("peekRegistryContext returns undefined with a cold cache (never fetches)", () => {
    _resetForTest();
    assert.equal(peekRegistryContext("MiniMax-M2.1", "api.minimax.chat"), undefined);
    assert.equal(peekRegistryContext("any-model"), undefined);
});

test("peekRegistryContext resolves provider-qualified keys from the warm cache", () => {
    _setForTest({
        "minimax/MiniMax-M2.1": { limit: { context: 204_800 } },
        "deepseek/deepseek-chat": { limit: { context: 1_000_000 } },
        "gpt-x": { limit: { context: 400_000 } },
    });
    assert.equal(peekRegistryContext("MiniMax-M2.1", "api.minimax.chat"), 204_800);
    assert.equal(peekRegistryContext("deepseek-chat", "api.deepseek.com"), 1_000_000);
    // Unknown host → bare model-name fallback still works.
    assert.equal(peekRegistryContext("gpt-x"), 400_000);
    // Known host but unlisted model → undefined (no bare-name hit).
    assert.equal(peekRegistryContext("deepseek-chat", "api.minimax.chat"), undefined);
});

test("unknown relay host falls back to provider-prefixed registry keys", () => {
    _setForTest({
        "deepseek/deepseek-v4-flash": { limit: { context: 1_000_000 } },
        "minimax/MiniMax-M2.1": { limit: { context: 204_800 } },
        "gpt-x": { limit: { context: 400_000 } },
    });
    // Relay host absent from HOST_TO_PROVIDER: bare name misses, but the
    // provider-prefixed key still resolves (issue #282).
    assert.equal(peekRegistryContext("deepseek-v4-flash", "freeinference.org"), 1_000_000);
    assert.equal(peekRegistryContext("MiniMax-M2.1", "some-relay.example"), 204_800);
    // No host at all triggers the same fallback scan.
    assert.equal(peekRegistryContext("deepseek-v4-flash"), 1_000_000);
    // A bare key, when present, still wins without scanning.
    assert.equal(peekRegistryContext("gpt-x", "freeinference.org"), 400_000);
});

test("conflicting provider-prefixed matches take the max window (no silent static fallback)", () => {
    _setForTest({
        "prov-a/ambig": { limit: { context: 100_000 } },
        "prov-b/ambig": { limit: { context: 200_000 } },
    });
    assert.equal(peekRegistryContext("ambig", "relay.example"), 200_000);
});

test("variant conflict takes max before falling through to the base name", () => {
    _setForTest({
        "prov-a/v-ambig-thinking": { limit: { context: 100_000 } },
        "prov-b/v-ambig-thinking": { limit: { context: 300_000 } },
        "prov-c/v-ambig": { limit: { context: 200_000 } },
    });
    assert.equal(peekRegistryContext("v-ambig-thinking", "relay.example"), 300_000);
});

test("relay fallback scan is slash-bounded (no partial-name matches)", () => {
    _setForTest({ "deepseek/deepseek-v4-flash": { limit: { context: 1_000_000 } } });
    assert.equal(peekRegistryContext("v4-flash", "relay.example"), undefined);
    assert.equal(peekRegistryContext("flash", "relay.example"), undefined);
});

test("known-provider host does not cross-provider scan on a miss", () => {
    _setForTest({ "deepseek/deepseek-chat": { limit: { context: 1_000_000 } } });
    assert.equal(peekRegistryContext("deepseek-chat", "api.minimax.chat"), undefined);
});

test("bundled snapshot resolves relay-style bare names via provider-prefixed keys", () => {
    // Unknown relay host resolves Google/Anthropic bare model names via
    // provider-prefixed keys in the slimmed single-line snapshot.
    assert.equal(bundledSnapshotLookup("gemini-4-neon-xhigh", "freeinference.org"), 512_000);
    assert.equal(bundledSnapshotLookup("claude-opus-5-5-high", "freeinference.org"), 840_000);
});

test("contextFromRegistry resolves from the warm cache (same lookup, async)", async () => {
    _setForTest({ "minimax/MiniMax-M3": { limit: { context: 512_000 } } });
    assert.equal(await contextFromRegistry("MiniMax-M3", "api.minimax.chat"), 512_000);
});

test("registry entries without a usable context window are skipped", () => {
    _setForTest({
        "minimax/MiniMax-M0": {},
        "minimax/MiniMax-M0.5": { limit: {} },
        "minimax/MiniMax-M0.9": { limit: { context: 0 } },
    });
    assert.equal(peekRegistryContext("MiniMax-M0", "api.minimax.chat"), undefined);
    assert.equal(peekRegistryContext("MiniMax-M0.5", "api.minimax.chat"), undefined);
    assert.equal(peekRegistryContext("MiniMax-M0.9", "api.minimax.chat"), undefined);
});

test("_resetForTest clears the warm cache", () => {
    _setForTest({ "gpt-y": { limit: { context: 1 } } });
    assert.equal(peekRegistryContext("gpt-y"), 1);
    _resetForTest();
    assert.equal(peekRegistryContext("gpt-y"), undefined);
});

test("bundled snapshot ships real Google/Anthropic data and resolves known models", () => {
    // The committed snapshot must not be empty — it is the offline floor.
    const gemini4 = bundledSnapshotLookup("gemini-4-neon-xhigh", "daily-cloudcode-pa.googleapis.com");
    assert.equal(gemini4, 512_000, `gemini-4-neon-xhigh expected 512k, got ${gemini4}`);
    const gemini25 = bundledSnapshotLookup("gemini-2.5-pro", "generativelanguage.googleapis.com");
    assert.equal(gemini25, 1_048_576, `gemini-2.5-pro expected 1M, got ${gemini25}`);
    const claudeOpus = bundledSnapshotLookup("claude-opus-5-5-high", "daily-cloudcode-pa.googleapis.com");
    assert.equal(claudeOpus, 840_000, `claude-opus-5-5-high expected 840k, got ${claudeOpus}`);
    const claudeSonnet = bundledSnapshotLookup("claude-sonnet-4-6", "aiplatform.googleapis.com");
    assert.equal(claudeSonnet, 1_000_000, `claude-sonnet-4-6 expected 1M, got ${claudeSonnet}`);
    // Unknown model must miss (no bogus 200k-style guessing).
    assert.equal(bundledSnapshotLookup("totally-custom-model-x", "generativelanguage.googleapis.com"), undefined);
});

test("bundled snapshot is slimmed to Google/Anthropic/Vertex limit entries and stays compact (< 64 KB)", () => {
    const snap = (bundledRegistryForTestsOnly() ?? {}) as Record<string, { limit?: { context?: unknown; output?: unknown } }>;
    const keys = Object.keys(snap);
    assert.ok(keys.length >= 80, `expected >= 80 Google/Anthropic models in slimmed snapshot, got ${keys.length}`);
    let withContext = 0;
    let withOutput = 0;
    for (const k of keys) {
        assert.ok(
            k.startsWith("google/") || k.startsWith("anthropic/"),
            `unexpected non-Google/Anthropic provider key in slimmed snapshot: ${k}`,
        );
        const e = snap[k];
        if (typeof e.limit?.context === "number") withContext++;
        if (typeof e.limit?.output === "number") withOutput++;
    }
    assert.ok(withContext >= 80, `limit.context missing on entries (${withContext}/${keys.length})`);
    assert.ok(withOutput >= 80, `limit.output missing on entries (${withOutput}/${keys.length})`);
    const sizeBytes = statSync(SNAPSHOT_PATH).size;
    assert.ok(sizeBytes < 64 * 1024, `expected slimmed snapshot < 64 KB, got ${sizeBytes} bytes`);
});

test("newerFallback picks the newer source, tolerating missing sides", () => {
    const now = Date.now();
    assert.equal(newerFallback(now, now - 1000), "disk");
    assert.equal(newerFallback(now - 1000, now), "snapshot");
    assert.equal(newerFallback(now, now), "disk"); // tie → disk (already resident)
    assert.equal(newerFallback(undefined, now), "snapshot");
    assert.equal(newerFallback(now, 0), "disk");
    assert.equal(newerFallback(undefined, 0), "none");
});

test("prefixed relay/vLLM ids reach the registry via the bare basename (#736)", () => {
    _setForTest({
        "alibaba/qwen3.8-27b": { limit: { context: 262_144 } },
    });
    // The exact #736 shape: vLLM serves "qwen/qwen3.8-27b" while models.dev
    // only knows "alibaba/qwen3.8-27b". The exact key misses and the
    // full-name suffix scan looks for keys ending in "/qwen/qwen3.8-27b" —
    // only the bare-basename fallback reaches the cross-provider scan.
    assert.equal(peekRegistryContext("qwen/qwen3.8-27b", "localhost:1234"), 262_144);
    assert.equal(peekRegistryContext("qwen/qwen3.8-27b"), 262_144);
});

test("a genuinely listed prefixed id outranks the bare-basename fallback (#736)", () => {
    _setForTest({
        "relay/gpt-x": { limit: { context: 100_000 } },
        "other/gpt-x": { limit: { context: 999_999 } },
    });
    assert.equal(peekRegistryContext("relay/gpt-x", "some-relay.example"), 100_000);
    _setForTest({
        "other/gpt-x": { limit: { context: 999_999 } },
    });
    assert.equal(peekRegistryContext("relay/gpt-x", "some-relay.example"), 999_999);
});

test("bundled snapshot resolves prefixed relay names offline via bare basename (#736)", () => {
    const geminiCtx = bundledSnapshotLookup("vertex/gemini-2.5-pro");
    assert.equal(geminiCtx, 1_048_576, `snapshot should resolve vertex/gemini-2.5-pro via google/gemini-2.5-pro (got ${geminiCtx})`);
    const claudeCtx = bundledSnapshotLookup("vertex/claude-sonnet-4-6");
    assert.equal(claudeCtx, 1_000_000, `snapshot should resolve vertex/claude-sonnet-4-6 via anthropic/claude-sonnet-4-6 (got ${claudeCtx})`);
});

test("cloudcode and relay hosts reach listed Gemini/Claude windows from the bundled snapshot", () => {
    assert.equal(providerFromHost("daily-cloudcode-pa.googleapis.com", "gemini-4-neon-xhigh"), "google");
    assert.equal(providerFromHost("daily-cloudcode-pa.googleapis.com", "claude-opus-5-5-high"), "anthropic");
    assert.equal(bundledSnapshotLookup("gemini-2.5-pro", "daily-cloudcode-pa.googleapis.com"), 1_048_576);
    assert.equal(bundledSnapshotLookup("claude-sonnet-4-6", "daily-cloudcode-pa.googleapis.com"), 1_000_000);
    assert.equal(bundledSnapshotLookup("claude-sonnet-4-6", "ai.comfly.org"), 1_000_000);
});

test("roster lookup is case-insensitive on exact keys and the relay scan (#2074)", () => {
    _setForTest({
        "minimax/MiniMax-M3": { limit: { context: 1_048_576 } },
        "google/gemma-4-E2B-it": { limit: { context: 131_072 } },
        "tencent/hy3": { limit: { context: 256_000 } },
    });
    // Exact-key branch (known-provider host): probe case differs from the roster key.
    assert.equal(peekRegistryContext("minimax-m3", "api.minimax.chat"), 1_048_576);
    assert.equal(peekRegistryContext("MINIMAX/MINIMAX-M3", "api.minimax.chat"), 1_048_576);
    // Relay suffix-scan branch: same folding.
    assert.equal(peekRegistryContext("HY3", "relay.example"), 256_000);
    assert.equal(peekRegistryContext("gemma-4-e2b-it", "relay.example"), 131_072);
    assert.equal(peekRegistryContext("minimax-m3"), 1_048_576);
    // Byte-exact keys still resolve identically (no precedence shift).
    assert.equal(peekRegistryContext("MiniMax-M3", "api.minimax.chat"), 1_048_576);
    // Genuinely absent models still miss.
    assert.equal(peekRegistryContext("nope-xyz", "relay.example"), undefined);
});


test("relay suffix lookup preserves nested ids, case collisions and table replacement", () => {
    _resetForTest();
    const rows = {
        "relayA/Family/Model": { limit: { context: 1000, output: 100 } },
        "relayB/family/model": { limit: { context: 2000, output: 80 } },
        "RELAYB/FAMILY/MODEL": { limit: { context: 3000, output: 90 } },
        "relayC/Other/Model": { limit: { context: 4000, output: 200 } },
        "relayD/Family/OtherModel": { limit: { context: 9000, output: 900 } },
        "relayE/Family/Modeling": { limit: { context: 8000, output: 800 } },
    };
    _setForTest(rows);
    for (let repeat = 0; repeat < 2; repeat++) {
        assert.equal(peekRegistryContext("Family/Model", "relay.example"), 3000);
        assert.equal(peekRegistryOutputLimit("FAMILY/MODEL", "relay.example"), 100);
        assert.equal(peekRegistryContext("model-thinking", "relay.example"), 4000);
        assert.equal(peekRegistryOutputLimit("model", "relay.example"), 200);
        assert.equal(peekRegistryContext("odel", "relay.example"), undefined);
        assert.equal(peekRegistryContext("Family/Model", "api.openai.com"), undefined);
        assert.equal(peekRegistryContext("relayB/family/model", "relay.example"), 2000);
    }
    _setForTest({ "new/Family/Model": { limit: { context: 7000, output: 700 } } });
    assert.equal(peekRegistryContext("family/model", "relay.example"), 7000);
    assert.equal(peekRegistryOutputLimit("model", "relay.example"), 700);
});
