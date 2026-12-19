import { COMPRESS_SETTING_FIELDS, loadConfigFile, safeReadJson } from "./file.js";
import { normalizeUrlKey, parseRouteEntry, rejectLegacyRoute, validSummaryCredentialName } from "./parse-route.js";
import { log as loggerLog } from "../logger.js";
import type { WireProtocol } from "../util.js";
import type {
    ModelEntry,
    NamedProviderModel,
    NamedProviderRecipe,
    ProviderRoute,
    ProviderRoutes,
    ResolvedModelEntry,
} from "./route-types.js";

/** Built-in context window for common model families, keyed by a lowercase
 *  prefix. This is a FALLBACK used when the per-route model declaration in
 *  providers.json does not cover a model. The per-route declaration (which
 *  the user controls) always wins, because the same model name can have
 *  different windows behind different relays. Generic family guesses (no
 *  specific known window) default to 200k, not 128k — a too-small guess
 *  strands the session in the preflight fail-fast loop while a too-large
 *  one self-heals on the first upstream overflow (#852). */
const CONTEXT_LIMIT_TABLE: Array<{ match: RegExp; limit: number }> = [
    { match: /^claude-/i, limit: 200_000 },
    { match: /^gpt-5/i, limit: 400_000 },
    { match: /^gpt-4\.1/i, limit: 1_000_000 },
    { match: /^gpt-4o/i, limit: 128_000 },
    { match: /^gpt-4-turbo/i, limit: 128_000 },
    { match: /^o[13]-/i, limit: 200_000 },
    // Antigravity (CloudCode) model line: gemini-4-* plus the
    // orchestrator/agent/worker/latest/lite ids served on cloudcode-pa.googleapis.com
    // all carry the 1M window (#6963) — the 200K fallback clamped
    // maxOutputTokens to the 4K floor at ~168K input and stranded turns at ~227K.
    { match: /^gemini-4/i, limit: 1_048_576 },
    { match: /^gemini-helium/i, limit: 1_048_576 },
    { match: /^gemini-(?:pro|flash)-(?:orchestrator|worker|agent|latest|lite)/i, limit: 1_048_576 },
    { match: /^gemini-3/i, limit: 1_048_576 },
    { match: /^gemini-2\.5/i, limit: 1_000_000 },
    { match: /^gemini-1\.5/i, limit: 1_000_000 },
    { match: /^glm-4\.6/i, limit: 128_000 },
    { match: /^glm-5/i, limit: 1_000_000 },
    { match: /^glm-/i, limit: 200_000 },
    // DeepSeek: flagship line (chat/reasoner/v4*/flash) is 1M on models.dev; only legacy r1/v3/ocr stay ~128k (#852).
    { match: /^deepseek-(r1|v3|ocr)/i, limit: 128_000 },
    { match: /^deepseek/i, limit: 1_000_000 },
    { match: /^minimax/i, limit: 204_800 },
    { match: /^qwen/i, limit: 200_000 },
    { match: /^kimi/i, limit: 200_000 },
    { match: /^llama-/i, limit: 200_000 },
];

// Relay/vLLM deployments serve models under "prefix/name" ids that miss
// every ^-anchored pattern ("meta-llama/Llama-4" vs /^llama-/i, #736). The
// bare basename is the PRIMARY family signal: a family rule describes the
// MODEL, and testing the full id first lets the provider segment hijack the
// match ("Kimi/glm-5" → ^kimi 200K instead of ^glm-5 1M; "deepseek/
// deepseek-r1" skips the specific ^deepseek-(r1|v3|ocr) rule because of the
// "/" and falls to broad ^deepseek 1M — #2074). Custom-provider gateways go
// one layer deeper still: "vendor/region:model" ids ("liuyue/cn:
// deepseek-v4.1-flash" — #5907), where even the basename carries a namespace
// prefix before the colon. Every root therefore ALSO yields its tail after
// the LAST colon as a candidate, tested strictly AFTER the un-stripped root:
// the tail is the last-resort model-part form, and a tag-shaped suffix
// ("gpt-5:o3-preview" → "o3-preview") could false-match an unrelated family
// rule if it were tested first. The full id remains the FALLBACK for tails
// carrying no family signal whose provider segment does ("qwen/qwq-32b").
function modelRoots(model: string): string[] {
    const roots: string[] = [];
    const push = (root: string): void => {
        if (root.length > 0 && !roots.includes(root)) roots.push(root);
    };
    const colonTail = (root: string): string => {
        const colon = root.lastIndexOf(":");
        return colon >= 0 && colon < root.length - 1 ? root.slice(colon + 1) : "";
    };
    const slash = model.lastIndexOf("/");
    const basename = slash > 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
    push(basename);
    push(colonTail(basename));
    if (basename !== model) {
        push(model);
        push(colonTail(model));
    }
    return roots;
}

export function lookupContextLimit(model: string | undefined): number | undefined {
    if (!model) return undefined;
    for (const root of modelRoots(model)) {
        for (const entry of CONTEXT_LIMIT_TABLE) {
            if (entry.match.test(root)) return entry.limit;
        }
    }
    return undefined;
}

// #1321: model families where ONE id serves multiple context tiers and the
// larger tier requires explicit per-request negotiation — Anthropic's
// context-Nm beta header or an [Nm]-suffixed model name. models.dev
// advertises the MAX tier, but a plain plan serves the standard window until
// that negotiation happens; budgeting against the advertised max pushes every
// percentage threshold beyond the client's own wall (#1310 item 2 → #1321).
// The proxy caps registry-derived windows at the built-in standard window for
// these families when no tier evidence is present. Every other family keeps
// fresher-source-wins (#344/#852): a stale-low table entry must never pin a
// grown registry window.
const TIER_GATED_FAMILIES: Array<{ match: RegExp }> = [
    { match: /^claude-/i },
];

export function tierGatedStandardWindow(model: string | undefined): number | undefined {
    if (!model) return undefined;
    for (const root of modelRoots(model)) {
        if (!TIER_GATED_FAMILIES.some((fam) => fam.match.test(root))) continue;
        for (const entry of CONTEXT_LIMIT_TABLE) {
            if (entry.match.test(root)) return entry.limit;
        }
    }
    return undefined;
}

/** Floor for the EFFECTIVE context window (after output-headroom reservation)
 *  when the window came from a low-confidence fallback — the built-in table
 *  above or the env default — rather than an authoritative source (plugin
 *  report, launcher declaration, models.dev registry, per-route config). Fallback values are guesses, and the two error
 *  directions are asymmetric: a too-small guess strands the session on a
 *  permanent compression treadmill (issue #282: 128k table value − 64k
 *  max_tokens → 64k effective for a 1M-window model), while a too-large guess
 *  self-heals on the first upstream overflow. */
export const FALLBACK_EFFECTIVE_WINDOW_FLOOR = 100_000;

/** Resolve the context-window limit for a request. Priority:
 *  1. Per-URL per-model declaration in config (user-controlled, most accurate).
 *     The upstreamUrl is matched against config keys by **longest-prefix wins**
 *     (the key is a string the user wrote, identical to what follows /bili/ in
 *     the zero-config baseURL). A shallow key like "https://open.bigmodel.cn"
 *     matches all paths on that host; a deep key like
 *     "https://open.bigmodel.cn/api/anthropic" matches only that endpoint.
 *  2. Built-in CONTEXT_LIMIT_TABLE (by model name prefix)
 *  Returns undefined if neither matches — caller falls back to the env default. */
export function resolveContextLimit(
    routes: ProviderRoutes,
    upstreamUrl: string | undefined,
    model: string | undefined,
): number | undefined {
    return resolveConfiguredContextLimit(routes, upstreamUrl, model) ?? lookupContextLimit(model);
}

/** #2317: the matched providers key itself (longest-URL-prefix, same rule as
 *  findRoute) — or undefined when no key matches. Diagnostics need the KEY a
 *  request resolved against (or proof of a route-miss), which findRoute's
 *  route-object return cannot express. A key matches if upstreamUrl === key OR
 *  upstreamUrl starts with key + "/" (boundary-safe: "https://x.com" does not
 *  match "https://x.com.evil"); longest (most specific) key wins. */
export function findRouteKey(routes: ProviderRoutes, upstreamUrl: string | undefined): string | undefined {
    if (!upstreamUrl) return undefined;
    let bestKey = "";
    for (const key of Object.keys(routes)) {
        if (upstreamUrl === key || upstreamUrl.startsWith(key + "/")) {
            if (key.length > bestKey.length) bestKey = key;
        }
    }
    return bestKey || undefined;
}

/** Longest-URL-prefix match over the providers map. Returns the most specific
 *  ProviderRoute whose key is a prefix of `upstreamUrl`, or undefined. Shared by
 *  context-limit / compress-protocol / compress-settings resolution. */
export function findRoute(routes: ProviderRoutes, upstreamUrl: string | undefined): ProviderRoute | undefined {
    const key = findRouteKey(routes, upstreamUrl);
    return key ? routes[key] : undefined;
}

/** #5612: clients like Qoder Desktop rewrite model ids client-side (`/`,`.`→`-`),
 *  so an EXACT-name lookup misses the operator's declared entry and silently
 *  falls to defaults. This canonical key treats `/`, `.`, `_` as interchangeable
 *  and is case-insensitive; callers use it ONLY as a guarded fallback after an
 *  exact match fails (see resolveModelEntryOnModels). */
export function canonicalModelKey(name: string): string {
    return name.toLowerCase().replace(/[./_]/g, "-");
}

const MODEL_VARIANT_SUFFIXES = [
    "-interleaved-thinking",
    "-thinking",
    "-reasoning",
    "-extended",
    "-tiered",
    "-sonar",
    "-fast",
    "-xhigh",
    "-high",
    "-medium",
    "-low",
] as const;

function stripModelVariantSuffixes(canon: string): string[] {
    const out: string[] = [];
    let cur = canon;
    for (;;) {
        let stripped = false;
        for (const suffix of MODEL_VARIANT_SUFFIXES) {
            if (cur.length > suffix.length && cur.endsWith(suffix)) {
                cur = cur.slice(0, -suffix.length);
                if (/[a-z0-9]/.test(cur)) out.push(cur);
                stripped = true;
                break;
            }
        }
        if (!stripped) {
            const m = cur.match(/(?:-\d+k|\[[0-9]+[mk]\])$/);
            if (m && cur.length > m[0].length) {
                cur = cur.slice(0, -m[0].length);
                if (/[a-z0-9]/.test(cur)) out.push(cur);
                stripped = true;
            }
        }
        if (!stripped) break;
    }
    return out;
}

function matchCanonicalModelKey(
    models: Record<string, ModelEntry>,
    targetCanon: string,
): { status: "hit"; name: string } | { status: "ambiguous" } | { status: "miss" } {
    let hit: string | undefined;
    for (const name of Object.keys(models)) {
        if (name.includes("*")) continue;
        if (canonicalModelKey(name) === targetCanon) {
            if (hit === undefined) hit = name;
            else return { status: "ambiguous" };
        }
    }
    return hit !== undefined ? { status: "hit", name: hit } : { status: "miss" };
}

function wildcardPatternToRegex(patternCanon: string): RegExp {
    const escaped = patternCanon.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`);
}

function wildcardSpecificity(patternCanon: string): number {
    let literal = 0;
    for (let i = 0; i < patternCanon.length; i++) {
        if (patternCanon.charCodeAt(i) !== 42) literal++;
    }
    return literal;
}

function mergeCompressOverlay(
    base: ModelEntry["compress"],
    over: ModelEntry["compress"],
): ModelEntry["compress"] {
    if (!base) return over;
    if (!over) return base;
    return {
        ...base,
        ...over,
        ...(base.batchPrune || over.batchPrune
            ? { batchPrune: { ...(base.batchPrune ?? {}), ...(over.batchPrune ?? {}) } }
            : {}),
        ...(base.ccr || over.ccr
            ? { ccr: { ...(base.ccr ?? {}), ...(over.ccr ?? {}) } }
            : {}),
        ...(base.tierNudgeTokens || over.tierNudgeTokens
            ? { tierNudgeTokens: { ...(base.tierNudgeTokens ?? {}), ...(over.tierNudgeTokens ?? {}) } }
            : {}),
        ...(base.priceProfile || over.priceProfile
            ? { priceProfile: { ...(base.priceProfile ?? {}), ...(over.priceProfile ?? {}) } }
            : {}),
        ...(base.ingestClean || over.ingestClean
            ? { ingestClean: { ...(base.ingestClean ?? {}), ...(over.ingestClean ?? {}) } }
            : {}),
        ...(base.compressAudit || over.compressAudit
            ? { compressAudit: { ...(base.compressAudit ?? {}), ...(over.compressAudit ?? {}) } }
            : {}),
        ...(base.absorb || over.absorb
            ? { absorb: { ...(base.absorb ?? {}), ...(over.absorb ?? {}) } }
            : {}),
        ...(base.prompts || over.prompts
            ? { prompts: { ...(base.prompts ?? {}), ...(over.prompts ?? {}) } }
            : {}),
        ...(base.blockOps || over.blockOps
            ? { blockOps: { ...(base.blockOps ?? {}), ...(over.blockOps ?? {}) } }
            : {}),
        ...(base.search || over.search
            ? { search: { ...(base.search ?? {}), ...(over.search ?? {}) } }
            : {}),
        ...((over.minCompressRangeChars ?? over.minCompressRange ?? base.minCompressRangeChars ?? base.minCompressRange) !== undefined
            ? { minCompressRangeChars: over.minCompressRangeChars ?? over.minCompressRange ?? base.minCompressRangeChars ?? base.minCompressRange }
            : {}),
    };
}

function mergeModelEntry(base: ModelEntry, over: ModelEntry): ModelEntry {
    const merged: ModelEntry = { ...base, ...over };
    if (base.compress !== undefined || over.compress !== undefined) {
        merged.compress = mergeCompressOverlay(base.compress, over.compress);
    }
    return merged;
}

function matchWildcardEntries(
    models: Record<string, ModelEntry>,
    targetCanon: string,
): { status: "hit"; entries: Array<{ name: string; entry: ModelEntry }>; topName: string } | { status: "ambiguous" } | { status: "miss" } {
    const matches: Array<{ name: string; entry: ModelEntry; specificity: number }> = [];
    for (const [name, entry] of Object.entries(models)) {
        if (!name.includes("*")) continue;
        const patCanon = canonicalModelKey(name);
        if (patCanon.length === 0) continue;
        if (wildcardPatternToRegex(patCanon).test(targetCanon)) {
            matches.push({ name, entry, specificity: wildcardSpecificity(patCanon) });
        }
    }
    if (matches.length === 0) return { status: "miss" };
    matches.sort((a, b) => a.specificity - b.specificity);
    // Refuse equal-specificity ties between distinct wildcard patterns (same
    // safety posture as matchCanonicalModelKey).
    for (let i = 1; i < matches.length; i++) {
        if (matches[i].specificity === matches[i - 1].specificity) {
            return { status: "ambiguous" };
        }
    }
    return {
        status: "hit",
        entries: matches.map(({ name, entry }) => ({ name, entry })),
        topName: matches[matches.length - 1].name,
    };
}

function applyWildcardAncestors(
    models: Record<string, ModelEntry>,
    targetCanon: string,
    directEntry: ModelEntry,
): ModelEntry {
    const wild = matchWildcardEntries(models, targetCanon);
    if (wild.status !== "hit") return directEntry;
    let merged = wild.entries[0].entry;
    for (let i = 1; i < wild.entries.length; i++) {
        merged = mergeModelEntry(merged, wild.entries[i].entry);
    }
    return mergeModelEntry(merged, directEntry);
}

function resolveModelEntryOnModels(
    models: Record<string, ModelEntry> | undefined,
    model: string | undefined,
): ResolvedModelEntry {
    if (!model || !models) return {};
    const canon = canonicalModelKey(model);
    const exact = models[model];
    if (exact !== undefined && !model.includes("*")) {
        return { entry: canon.length > 0 ? applyWildcardAncestors(models, canon, exact) : exact };
    }
    if (canon.length === 0) return {};
    const direct = matchCanonicalModelKey(models, canon);
    if (direct.status === "hit") {
        return {
            entry: applyWildcardAncestors(models, canon, models[direct.name]),
            declaredName: direct.name,
            viaNormalization: true,
        };
    }
    if (direct.status === "ambiguous") return {};
    // Guarded variant-suffix fallback: iteratively peel known inference/tier
    // suffixes (-thinking, -tiered, -xhigh, -high, -medium, -low, -\d+k, etc.)
    // without crossing major versions or distinct model lines. Ambiguity refuses.
    for (const candidate of stripModelVariantSuffixes(canon)) {
        const res = matchCanonicalModelKey(models, candidate);
        if (res.status === "hit") {
            return {
                entry: applyWildcardAncestors(models, canon, models[res.name]),
                declaredName: res.name,
                viaNormalization: true,
            };
        }
        if (res.status === "ambiguous") return {};
    }
    // Layered wildcard/prefix inheritance (e.g. "claude-*" -> "claude-sonnet-*",
    // "gemini-4-*" -> "gemini-4-hydrogen*"): merge matching patterns from least
    // specific to most specific so family defaults are declared once.
    const wild = matchWildcardEntries(models, canon);
    if (wild.status === "hit") {
        let merged = wild.entries[0].entry;
        for (let i = 1; i < wild.entries.length; i++) {
            merged = mergeModelEntry(merged, wild.entries[i].entry);
        }
        return { entry: merged, declaredName: wild.topName, viaNormalization: true };
    }
    return {};
}

/** Per-model entry resolution for a request's model id: exact providers-table
 *  match first (unchanged behavior), then a guarded canonical-key match (#5612).
 *  Shared by every per-model lookup (context/output/compress/benefit/keepalive)
 *  so the renamed-id miss is fixed once, not per call site. */
export function resolveModelEntry(
    routes: ProviderRoutes,
    upstreamUrl: string | undefined,
    model: string | undefined,
): ResolvedModelEntry {
    return resolveModelEntryOnModels(findRoute(routes, upstreamUrl)?.models, model);
}

/** Route-shaped variant for callers that already hold the matched ProviderRoute
 *  (billing resign, cache keepalive). Same exact→guarded-normalized contract. */
export function resolveModelEntryOnRoute(
    route: ProviderRoute | undefined,
    model: string | undefined,
): ResolvedModelEntry {
    return resolveModelEntryOnModels(route?.models, model);
}

export function resolveConfiguredContextLimit(
    routes: ProviderRoutes,
    upstreamUrl: string | undefined,
    model: string | undefined,
): number | undefined {
    if (!model || !upstreamUrl) return undefined;
    const m = resolveModelEntry(routes, upstreamUrl, model).entry;
    if (m?.context && m.context > 0) return m.context;
    return undefined;
}

/** #924: the operator-declared max OUTPUT of a model (ModelEntry.output,
 *  documented as the model's max output size) — the mirror of
 *  resolveConfiguredContextLimit for the output-headroom fallback chain. When
 *  the request carries no output budget at all (Codex native Responses sends
 *  no max_output_tokens), this outranks the auto-fetched models.dev ceiling —
 *  same order as the window resolution (#344). */
export function resolveConfiguredOutputLimit(
    routes: ProviderRoutes,
    upstreamUrl: string | undefined,
    model: string | undefined,
): number | undefined {
    if (!model || !upstreamUrl) return undefined;
    const m = resolveModelEntry(routes, upstreamUrl, model).entry;
    if (m?.output && m.output > 0) return m.output;
    return undefined;
}

export function resolveCompressProtocol(routes: ProviderRoutes, upstreamUrl: string | undefined): "tools" | "marker" | undefined {
    return findRoute(routes, upstreamUrl)?.compressProtocol;
}

/** #1909: the user-declared wire protocol for this destination — scans ALL
 *  matching keys longest-prefix-first and returns the deepest key that
 *  explicitly declares `protocol`. Unlike findRoute (single longest entry,
 *  every field from it), this one field resolves through the prefix hierarchy:
 *  a host-level declaration inherits down onto path-scoped keys that stay
 *  silent, and a path-scoped declaration needs no duplication of the host
 *  entry to take effect. The other fields keep findRoute's single-entry
 *  semantics — a protocol-only path key still wins for them under its subtree.
 *  undefined = no
 *  declaration anywhere → callers fall back to the built-in path-suffix
 *  inference. The query string is ignored (same as the built-in table). */
export function resolveDeclaredProtocol(routes: ProviderRoutes, url: string | undefined): WireProtocol | undefined {
    if (!url) return undefined;
    const path = url.split("?", 2)[0];
    let best: WireProtocol | undefined;
    let bestLen = -1;
    for (const key of Object.keys(routes)) {
        if (routes[key].protocol === undefined) continue;
        if (path === key || path.startsWith(key + "/")) {
            if (key.length > bestLen) { bestLen = key.length; best = routes[key].protocol; }
        }
    }
    return best;
}

/** The routing fields a provider entry can carry — exactly what
 *  {@link parseRouteEntry} consumes per route. When they sit on a non-URL key
 *  WITHOUT `bind` they are inert (longest-prefix matching never hits a name),
 *  so loadRoutes warns loudly instead of letting them sit dead (#1469). */
const NAMED_PROVIDER_ROUTING_FIELDS = ["compress", "models", "proxy", "passthrough", "compressProtocol", "protocol", "compat", "imageBilling", "imageTokenCap"] as const;

// Once-per-signature dedup so hot-reload / repeated launcher loads don't spam
// the same named-provider warning (same pattern as the absorb warnings below).
const seenNamedProviderWarnings = new Set<string>();

function warnNamedProviderOnce(signature: string, message: string): void {
    if (seenNamedProviderWarnings.has(signature)) return;
    seenNamedProviderWarnings.add(signature);
    loggerLog("warn", `[acp-config] ${message}`);
}

function warnInertRoutingFields(key: string, obj: Record<string, unknown> | null): void {
    if (!obj) return;
    // A dialing recipe (baseUrl/api/...) re-scopes "models": on a recipe entry
    // it is the model REGISTRY the summary chain references, not routing — so
    // only warn for fields that are genuinely dead routing config there.
    const recipe = obj.baseUrl !== undefined || obj.api !== undefined;
    const inert = NAMED_PROVIDER_ROUTING_FIELDS.filter((f) => f in obj && obj[f] !== undefined && !(recipe && f === "models"));
    if (inert.length === 0) return;
    warnNamedProviderOnce(
        `inert:${key}:${inert.join(",")}`,
        `providers."${key}" carries routing fields without "bind" [${inert.join(", ")}] — they are inert (add "bind": "<upstream base URL>" to apply them, or move them under the URL entry)`,
    );
}


/** #3675: compress-block keys written on the ROUTE ROOT (URL lane or named
 *  entry) are silently dropped by parseRouteEntry — the same silent-inert
 *  class as the #1469 routing fields, one level down. Recognition is
 *  COMPRESS_SETTING_FIELDS (defined below; kept in sync with
 *  parseCompressSettings): every member is inert at a route root, and none of
 *  them may be added to parseRouteEntry's whitelist while this warning exists.
 *  Dialing recipes are skipped — their own parser rejects unknown root fields
 *  loudly (parseNamedProviderRecipe throws → chain disabled with a warning),
 *  so a second signal here would only add noise. */
function warnCompressOnlyFieldsAtRouteRoot(key: string, obj: Record<string, unknown> | null): void {
    if (!obj) return;
    if (obj.baseUrl !== undefined || obj.api !== undefined) return;
    const misplaced = Object.keys(obj).filter((f) => obj[f] !== undefined && COMPRESS_SETTING_FIELDS.has(f));
    if (misplaced.length === 0) return;
    warnNamedProviderOnce(
        `route-root-compress:${key}:${misplaced.join(",")}`,
        `providers."${key}" carries compress-block keys [${misplaced.join(", ")}] at the route root — they are inert there (move them under providers."${key}".compress to apply)`,
    );
}

/** True when the providers-map key is itself a URL lane (http/https/mitm
 *  scheme — mitm:// is the README-documented lookup key for MITM traffic).
 *  Anything else is a NAMED key (provider id): routing-inert on its own,
 *  meaningful via `compactionOptIn` (#1392) and/or `bind` (#1469).
 *  Exported so the whole-file config save path (web/api.ts) classifies URL
 *  lanes vs named recipes with the SAME predicate the runtime uses, instead
 *  of an https-only regex that mis-rejects documented mitm:// lanes (#5620). */
export function isUrlLikeKey(key: string): boolean {
    return /^(https?|mitm):\/\//i.test(key.trim());
}

/** Normalize a `bind` value to its route-table key. Only http(s) base URLs
 *  are valid targets — the bound lane must be reachable by the request path's
 *  URL-prefix matching. Returns undefined for anything else. */
function normalizeBindTarget(raw: string): string | undefined {
    try {
        const u = new URL(raw.trim());
        if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
        return normalizeUrlKey(u.href);
    } catch {
        return undefined;
    }
}

function cloneJsonValue(value: unknown): unknown {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(cloneJsonValue);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = cloneJsonValue(v);
    return out;
}

/** Deep-merge two route shapes where `winner` beats `filler` field-by-field:
 *  when both sides hold a plain object under one key the merge recurses into
 *  it; every other case (scalar vs scalar, array vs anything, object vs
 *  scalar) takes the winner's value wholesale — arrays are never element-
 *  merged. The result is a fresh copy; inputs are never shared or mutated.
 *  Used by loadRoutes to fold a named provider's `bind` alias into its URL
 *  lane (#1469). */
function fillRouteGaps(winner: unknown, filler: unknown): unknown {
    const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
    const fillerObj = isObj(filler) ? filler : null;
    if (!fillerObj) return cloneJsonValue(winner);
    const winnerObj = isObj(winner) ? winner : null;
    if (!winnerObj) return cloneJsonValue(filler);
    const out: Record<string, unknown> = {};
    for (const [k, fv] of Object.entries(fillerObj)) out[k] = cloneJsonValue(fv);
    for (const [k, wv] of Object.entries(winnerObj)) {
        const fv = k in out ? out[k] : undefined;
        out[k] = isObj(wv) && isObj(fv) ? fillRouteGaps(wv, fv) : cloneJsonValue(wv);
    }
    return out;
}

const NAMED_PROVIDER_RECIPE_FIELDS = ["baseUrl", "api", "apiKeyEnv", "credentialRef", "models"] as const;

/** Parse one named-entry recipe. THROWS on an invalid shape — the web save
 *  path surfaces it as a 400; loadNamedProviders catches and warns instead
 *  (a broken recipe disables its chain references loudly, never the proxy). */
export function parseNamedProviderRecipe(value: unknown): NamedProviderRecipe {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("a named provider recipe must be an object");
    const obj = value as Record<string, unknown>;
    const unknownKeys = Object.keys(obj).filter((key) => ![...NAMED_PROVIDER_RECIPE_FIELDS, "bind", "compactionOptIn"].includes(key));
    if (unknownKeys.length > 0) throw new Error(`unknown recipe fields on named provider entry [${unknownKeys.join(", ")}] — routing fields need "bind"; credentials must use apiKeyEnv/credentialRef`);
    if (typeof obj.baseUrl !== "string" || !obj.baseUrl.trim() || obj.baseUrl.length > 2048) throw new Error("recipe baseUrl must be a non-empty string");
    if (obj.api !== "anthropic" && obj.api !== "openai" && obj.api !== "responses" && obj.api !== "google") throw new Error(`recipe api must be one of: anthropic, openai, responses, google (got ${JSON.stringify(obj.api)})`);
    if (obj.apiKeyEnv !== undefined && (typeof obj.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(obj.apiKeyEnv))) throw new Error("recipe apiKeyEnv must be an environment variable name");
    if (obj.credentialRef !== undefined && (typeof obj.credentialRef !== "string" || !validSummaryCredentialName(obj.credentialRef))) throw new Error("recipe credentialRef must be a secret-store credential name");
    if (obj.apiKeyEnv !== undefined && obj.credentialRef !== undefined) throw new Error("recipe carries both apiKeyEnv and credentialRef — pick one");
    if (obj.apiKeyEnv === undefined && obj.credentialRef === undefined) throw new Error("recipe needs a credential reference (apiKeyEnv or credentialRef)");
    if (!obj.models || typeof obj.models !== "object" || Array.isArray(obj.models) || Object.keys(obj.models).length === 0) throw new Error("recipe models must be a non-empty object of model entries");
    const models: Record<string, NamedProviderModel> = {};
    for (const [id, raw] of Object.entries(obj.models)) {
        const knobs = (raw && typeof raw === "object" && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
        const unknown = Object.keys(knobs).filter((key) => !["contextWindow", "outputTokens", "stream"].includes(key));
        if (unknown.length > 0) throw new Error(`unknown fields on recipe model "${id}" [${unknown.join(", ")}]`);
        if (knobs.contextWindow !== undefined && (typeof knobs.contextWindow !== "number" || !Number.isSafeInteger(knobs.contextWindow) || knobs.contextWindow < 2048 || knobs.contextWindow > 10_000_000)) throw new Error(`recipe model "${id}" contextWindow must be an integer in [2048, 10000000]`);
        if (knobs.outputTokens !== undefined && (typeof knobs.outputTokens !== "number" || !Number.isSafeInteger(knobs.outputTokens) || knobs.outputTokens < 128)) throw new Error(`recipe model "${id}" outputTokens must be an integer >= 128`);
        if (knobs.stream !== undefined && typeof knobs.stream !== "boolean") throw new Error(`recipe model "${id}" stream must be a boolean`);
        models[id] = { ...(knobs.contextWindow !== undefined ? { contextWindow: knobs.contextWindow } : {}), ...(knobs.outputTokens !== undefined ? { outputTokens: knobs.outputTokens } : {}), ...(knobs.stream !== undefined ? { stream: knobs.stream } : {}) };
    }
    return { baseUrl: obj.baseUrl.trim().replace(/\/+$/, ""), api: obj.api, ...(obj.apiKeyEnv !== undefined ? { apiKeyEnv: obj.apiKeyEnv } : {}), ...(obj.credentialRef !== undefined ? { credentialRef: obj.credentialRef } : {}), models };
}

/** True when the entry carries recipe fields (used to re-scope the inert
 *  warning: on a recipe entry `models` is a registry, not routing). */
export function isNamedProviderRecipeShape(value: unknown): boolean {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const obj = value as Record<string, unknown>;
    return obj.baseUrl !== undefined || obj.api !== undefined;
}

function collectNamedProviders(providers: Record<string, unknown>): Record<string, NamedProviderRecipe> {
    const out: Record<string, NamedProviderRecipe> = {};
    for (const [key, value] of Object.entries(providers)) {
        if (isUrlLikeKey(key) || value === null || typeof value !== "object" || Array.isArray(value)) continue;
        if (!isNamedProviderRecipeShape(value)) continue;
        if (!validSummaryCredentialName(key)) {
            warnNamedProviderOnce(`recipe-name:${key}`, `providers."${key}" is not a valid recipe name ([A-Za-z0-9][A-Za-z0-9_-]{0,63}) — the entry is ignored`);
            continue;
        }
        try {
            out[key] = parseNamedProviderRecipe(value);
        } catch (error) {
            warnNamedProviderOnce(`recipe:${key}`, `providers."${key}" has an invalid recipe (${error instanceof Error ? error.message : String(error)}) — chains referencing it are disabled`);
        }
    }
    return out;
}

/** Named dialing recipes from the same sources `loadRoutes` reads (external
 *  ACP_PROVIDERS file entries replace inline ones wholesale). Re-read per
 *  call like every other config-file consumer; the server snapshots it next
 *  to routes and refreshes both on web Apply. */
export function loadNamedProviders(env: NodeJS.ProcessEnv = process.env, fileConfig = loadConfigFile()): Record<string, NamedProviderRecipe> {
    const out: Record<string, NamedProviderRecipe> = {};
    const routesPath = env.ACP_PROVIDERS ?? fileConfig.providersPath ?? "";
    if (routesPath) {
        const parsed = safeReadJson(routesPath);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) Object.assign(out, collectNamedProviders(parsed as Record<string, unknown>));
    }
    if (fileConfig.providers) {
        const inline = collectNamedProviders(fileConfig.providers as unknown as Record<string, unknown>);
        for (const [name, recipe] of Object.entries(inline)) if (out[name] === undefined) out[name] = recipe;
    }
    return out;
}

/** Re-read ONLY the routes from the current config sources, returning a fresh
 *  ProviderRoutes object. Used by the web UI's "Apply" (hot-reload) button so
 *  provider/route changes take effect without restarting bili. Only routes are
 *  re-read — port/host/upstream can't change on a running server (the listen
 *  socket is already bound), so those stay as they were at startup. Mirrors the
 *  exact precedence of loadOptions: external ACP_PROVIDERS path > inline
 *  providers in the config file.
 *
 *  Named provider entries (#1469): a non-URL key carrying `bind` is a pure
 *  ALIAS for the bound URL lane — resolved HERE at config-load time only, so
 *  the request path keeps its single URL-prefix routing and names never appear
 *  on the wire. Precedence per field: an explicit URL-key entry beats any
 *  alias field; between sources the external ACP_PROVIDERS file beats inline
 *  config at every level (aliases fold in source order, first-set wins). A
 *  name key WITHOUT `bind` stays routing-inert (agent-side identity such as
 *  `compactionOptIn` only); if it nevertheless carries routing fields, a
 *  startup warning names the key and the inert fields instead of failing
 *  silently. */
export function loadRoutes(env: NodeJS.ProcessEnv = process.env, fileConfig = loadConfigFile()): ProviderRoutes {
    const routes: ProviderRoutes = {};
    const aliases: Array<{ target: string; route: ProviderRoute }> = [];
    // urlWins=true for the external ACP_PROVIDERS source (its entries replace
    // inline ones wholesale, as before); false for inline fileConfig.providers
    // (fills gaps only). Named entries with a valid `bind` never register under
    // their own key — they are collected and folded onto their target lane
    // AFTER both sources' URL keys are in place, so an explicit URL key always
    // outranks alias fields regardless of which file either came from.
    const ingest = (key: string, value: unknown, urlWins: boolean): void => {
        rejectLegacyRoute(key, value);
        const route = parseRouteEntry(value);
        if (!route) return;
        const obj = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
        const urlLike = isUrlLikeKey(key);
        // Before the bind branch on purpose: these keys are inert even on a
        // validly bound alias — parseRouteEntry never parses them, so the
        // fold onto the target lane cannot carry them.
        warnCompressOnlyFieldsAtRouteRoot(key, obj);
        if (obj && "bind" in obj) {
            const bind = obj.bind;
            if (typeof bind !== "string") {
                warnNamedProviderOnce(`bad-bind:${key}`, `providers."${key}".bind must be a string http(s) base URL — the entry stays routing-inert`);
            } else if (urlLike) {
                warnNamedProviderOnce(`bind-on-url:${key}`, `providers."${key}" has "bind" — ignored: URL keys are already lanes (remove "bind", or rename the key to make it a named entry)`);
            } else if (bind.trim().length > 0) {
                const target = normalizeBindTarget(bind);
                if (target) { aliases.push({ target, route }); return; }
                warnNamedProviderOnce(`bad-bind:${key}`, `providers."${key}".bind is not a valid http(s) base URL ("${bind}") — the entry stays routing-inert`);
            }
        }
        if (!urlLike) warnInertRoutingFields(key, obj);
        const normKey = normalizeUrlKey(key);
        if (urlWins || !routes[normKey]) routes[normKey] = route;
    };
    const routesPath = env.ACP_PROVIDERS ?? fileConfig.providersPath ?? "";
    if (routesPath) {
        const parsed = safeReadJson(routesPath);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) ingest(k, v, true);
        }
    }
    if (fileConfig.providers) {
        for (const [k, v] of Object.entries(fileConfig.providers)) ingest(k, v, false);
    }
    for (const { target, route } of aliases) {
        routes[target] = fillRouteGaps(routes[target], route) as ProviderRoute;
    }
    return routes;
}
