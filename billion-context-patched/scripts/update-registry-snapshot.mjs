#!/usr/bin/env node
/** Refresh src/registry-snapshot.json from models.dev (single-line Antigravity slim snapshot).

Single-line slimming policy (billion-context-antigravity):
- The bundled snapshot is inlined into dist/index.js at build time as the
  offline floor when models.dev is unreachable. To keep dist lean (~20 KB
  instead of ~1.05 MB), only Google / Anthropic / Vertex entries are retained:
  1. `models`: keep keys matching `/^(google|anthropic)\//i` or `/(gemini|claude)/i`,
     projected down to `{ limit: v.limit }` (only `limit.context` and
     `limit.output` are consumed at runtime; description/benchmarks/modalities
     are dropped).
  2. Built-in Antigravity offline fallback limits (`gemini-4-*`,
     `gemini-pro-orchestrator-neon`, `claude-*` variants aligned with
     `bili-antigravity.json` wildcard tiers) are
     supplemented when absent from models.dev so cold-start offline lookups hit
     their configured context/output windows immediately.
  3. `costs`: keep rows whose flattened `<host>/<model-id>` key matches
     `/^(google|anthropic|google-vertex|google-vertex-anthropic)\//i` and carries
     a positive finite `input` price.

Source endpoint: https://models.dev/catalog.json — NOT models.json.
models.json carries no pricing fields; per-model $/Mtok cost rows live nested
under providers.<host>.models.<id>.cost in catalog.json.

Run manually or before a release:
    npm run registry:snapshot

Node's global fetch ignores http(s)_proxy env vars, so the script tries the
configured shell proxy first (undici ProxyAgent) and falls back to a direct
connection. If BOTH fail the existing snapshot is left untouched (exit 1).
*/
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REGISTRY_URL = "https://models.dev/catalog.json";
const OUT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "registry-snapshot.json");
const proxyUrl = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY;

const MODEL_PROVIDER_RE = /^(google|anthropic)\//i;
const MODEL_FAMILY_RE = /(gemini|claude)/i;
const COST_PROVIDER_RE = /^(google|anthropic|google-vertex|google-vertex-anthropic)\//i;

// Offline fallback limits for Antigravity model families (aligned with
// bili-antigravity.json wildcard tiers) that may be absent from
// upstream models.dev snapshots; supplemented only when missing from catalog.json.
const ANTIGRAVITY_MODEL_LIMITS = {
    "google/gemini-4-neon-xhigh": { context: 512000, output: 262144 },
    "google/gemini-4-neon-high": { context: 512000, output: 262144 },
    "google/gemini-4-neon-medium": { context: 512000, output: 262144 },
    "google/gemini-4-neon-low": { context: 512000, output: 262144 },
    "google/gemini-4-neon": { context: 512000, output: 262144 },
    "google/gemini-pro-orchestrator-neon": { context: 512000, output: 262144 },
    "google/gemini-4-carbon-xhigh": { context: 512000, output: 262144 },
    "google/gemini-4-carbon-high": { context: 512000, output: 262144 },
    "google/gemini-4-carbon": { context: 512000, output: 262144 },
    "google/gemini-4-argon-xhigh": { context: 512000, output: 262144 },
    "google/gemini-4-argon-high": { context: 512000, output: 262144 },
    "google/gemini-4-argon": { context: 512000, output: 262144 },
    "google/gemini-4-helix-xhigh": { context: 512000, output: 262144 },
    "google/gemini-4-helix-high": { context: 512000, output: 262144 },
    "google/gemini-4-helix": { context: 512000, output: 262144 },
    "google/gemini-4-hydrogen-xhigh": { context: 512000, output: 262144 },
    "google/gemini-4-hydrogen-high": { context: 512000, output: 262144 },
    "google/gemini-4-hydrogen": { context: 512000, output: 262144 },
    "google/gemini-4-hydrogen-medium": { context: 512000, output: 262144 },
    "google/gemini-4-hydrogen-low": { context: 512000, output: 262144 },
    "google/gemini-4-hydrogen-tiered-xhigh": { context: 512000, output: 262144 },
    "google/gemini-4-hydrogen-tiered-high": { context: 512000, output: 262144 },
    "google/gemini-4-hydrogen-sonar": { context: 512000, output: 262144 },
    "anthropic/claude-opus-5-5-high": { context: 840000, output: 128000 },
    "anthropic/claude-opus-5-5": { context: 840000, output: 128000 },
    "anthropic/claude-sonnet-5-5": { context: 840000, output: 64000 },
    "anthropic/claude-haiku-5-5": { context: 840000, output: 64000 },
    "anthropic/claude-fable-5-2": { context: 840000, output: 128000 },
};

async function attempt(dispatcher) {
    const res = await fetch(REGISTRY_URL, {
        ...(dispatcher ? { dispatcher } : {}),
        signal: AbortSignal.timeout(20_000),
        headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

async function fetchFull() {
    if (proxyUrl) {
        try {
            const { ProxyAgent } = await import("undici");
            const full = await attempt(new ProxyAgent({ uri: proxyUrl }));
            console.log(`fetched models.dev via proxy ${proxyUrl}`);
            return full;
        } catch (e) {
            console.log(`proxy attempt failed (${e.message}); trying direct`);
        }
    }
    const full = await attempt(undefined);
    console.log("fetched models.dev direct");
    return full;
}

function filterModels(rawModels) {
    const models = {};
    for (const [key, value] of Object.entries(rawModels)) {
        if (!MODEL_PROVIDER_RE.test(key) && !MODEL_FAMILY_RE.test(key)) continue;
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const limit = value.limit;
        if (!limit || typeof limit !== "object" || Array.isArray(limit)) continue;
        models[key] = { limit };
    }
    for (const [key, limit] of Object.entries(ANTIGRAVITY_MODEL_LIMITS)) {
        if (!models[key]) models[key] = { limit };
    }
    return models;
}

function flattenCosts(providers) {
    const costs = {};
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) return costs;
    for (const [pid, p] of Object.entries(providers)) {
        const models = p && typeof p === "object" ? p.models : null;
        if (!models || typeof models !== "object" || Array.isArray(models)) continue;
        for (const [mid, m] of Object.entries(models)) {
            const key = `${pid}/${mid}`;
            if (!COST_PROVIDER_RE.test(key)) continue;
            const c = m && typeof m === "object" ? m.cost : null;
            if (!c || typeof c !== "object" || Array.isArray(c)) continue;
            if (typeof c.input !== "number" || !Number.isFinite(c.input) || c.input <= 0) continue;
            costs[key] = c;
        }
    }
    return costs;
}

let catalog;
try {
    catalog = await fetchFull();
} catch (e) {
    console.error(`could not fetch ${REGISTRY_URL}: ${e.message}`);
    console.error(`keeping the existing ${path.basename(OUT_FILE)} untouched`);
    process.exit(1);
}

if (!catalog || typeof catalog !== "object" || !catalog.models || typeof catalog.models !== "object" || Array.isArray(catalog.models)) {
    console.error(`unexpected catalog.json shape (missing top-level "models") — refusing to overwrite the snapshot`);
    process.exit(1);
}

const models = filterModels(catalog.models);
const costs = flattenCosts(catalog.providers);
const slim = { fetchedAt: new Date().toISOString(), count: Object.keys(models).length, models, costs };
const body = JSON.stringify(slim) + "\n";
await writeFile(OUT_FILE, body, "utf8");
console.log(`wrote ${OUT_FILE} (${slim.count} models, ${Object.keys(slim.costs).length} cost rows, ${(body.length / 1024).toFixed(1)} KB)`);
