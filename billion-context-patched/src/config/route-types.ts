import type { WireProtocol } from "../util.js";
import type { ImageBillingMode } from "../image-tokens.js";
import type { CompressSettings } from "./compress-types.js";

/** Each upstream URL may declare per-model context/output limits, mirroring the
 *  structure agents like opencode carry in their own model registry. This is
 *  the source of truth for the proxy: the LLM `/models` endpoint does NOT
 *  return context windows (verified across OpenAI/Anthropic/zhipu/comfly),
 *  so the proxy cannot discover them at runtime — the user must declare them.
 */
export type ProviderRoute = {
    models?: Record<string, ModelEntry>;
    /** Per-URL upstream HTTP proxy. Overrides the global `proxy`. Empty string
     *  means "explicitly direct" (override global with no proxy). Format:
     *  `http://host:port`. SOCKS5 is not supported yet. */
    proxy?: string;
    /** Per-URL Responses compress protocol. "marker" = text-trigger protocol
     *  (for upstreams that cannot coexist with a declared tools field).
     *  Default / "tools" = native function tools. */
    compressProtocol?: "tools" | "marker";
    /** #1909: declared wire protocol for this key's requests — forces the
     *  pipeline to treat matching POSTs as this protocol regardless of the
     *  built-in path-suffix table (relays that hang model endpoints off
     *  custom paths; MITM'd clients that cannot carry a /bili/ explicit
     *  marker). Resolved independently of every other field: ALL matching
     *  keys are scanned longest-prefix-first and the deepest key that
     *  EXPLICITLY declares `protocol` wins, so a host-level declaration keeps
     *  applying under a silent path-scoped key without duplication. The OTHER
     *  fields keep findRoute's single-entry longest-key semantics — a
     *  protocol-only path key still becomes the winning entry under its
     *  subtree for them. The /bili/<protocol>/ URL marker still outranks it; the
     *  body must still parse as the declared protocol or it relays verbatim
     *  (#1284). Invalid values reject the config load loudly. */
    protocol?: WireProtocol;
    /** Per-provider compression overrides (level 2 of 3). See CompressSettings. */
    compress?: CompressSettings;
    /** Per-provider wire-compat overrides. `roles` maps message roles to the
     *  role name this upstream accepts (e.g. `"developer": "system"`) —
     *  applied at the forward boundary to the FINAL wire body, covering
     *  client-sent roles and bili's own injected prompt alike (#552). Wins
     *  per key over the global `compat` block. `dropFields` (#1757) is an
     *  ADDITIVE union with the global list (a provider entry adds paths but
     *  cannot retract global ones): dot-separated plain-object key paths of
     *  client-sent fields this upstream's strict schema rejects. */
    compat?: { roles?: Record<string, string> };
    /** Route-scoped passthrough (#661): same semantics as the global
     *  `passthrough` flag, but only for requests whose upstream URL matches
     *  this route — request body forwarded byte-for-byte (no kernel
     *  round-trip, no render tags, no re-serialization), response piped
     *  verbatim, no session state. For upstreams whose anti-cheat fingerprints
     *  the request body (e.g. ZCode 405/3012). */
    passthrough?: boolean;
    /** Client-side routing exemption (#1622): this upstream never gets pointed
     *  through bili at all. Store-rewriting native lanes (zcode today) skip
     *  matching entries instead of wrapping them, so traffic flows
     *  client→upstream untouched — unlike `passthrough`, which still
     *  terminates at the proxy. Matched by the same longest-URL-prefix rule
     *  as every other provider field, so it is generic across lanes (an MITM
     *  lane could honor it by skipping interception for the domain). */
    direct?: boolean;
    /** Per-provider image billing mode (#767): "bytes" = ceil(base64/4), an
     *  EXPLICIT opt-in for byte-counting relays only; "pixels" = dimension-
     *  based tile estimate; "auto" (default) resolves to pixels for every host
     *  (#1843: base64/4 as an implicit default was a ±1500% estimate that
     *  poisoned every window gate). Wins over the global `imageBilling`; env
     *  BILI_IMAGE_BILLING wins over both. */
    imageBilling?: ImageBillingMode;
    /** #1843 L3: per-image token ceiling for this route — clamps each image's
     *  estimated cost (both billing modes). Wins over the global
     *  `imageTokenCap`; env BILI_IMAGE_TOKEN_CAP wins over both. Positive
     *  integer; undefined/unset = no cap. */
    imageTokenCap?: number;
    /** #1884 level-2 scheme-keyed re-sign overrides for this provider:
     *  key = lowercase signature scheme (e.g. "sdk-hmac-sha256"), per-field
     *  deepest wins over the global `resign` block (env still wins over
     *  both). The model-level knob lives one level deeper —
     *  `models.<name>.benefit` on this same provider key (#1884 level 3). */
    resign?: ResignSchemeMap;
    /** #2336 lane credential override (forward path): name of the environment
     *  variable holding the key bili sends upstream INSTEAD of the client's
     *  own credential for this lane. Exactly one of apiKeyEnv/credentialRef;
     *  replacement rules — `authorization` is replaced only when the client's
     *  value is a Bearer token (other schemes are signature-owned and kept),
     *  `x-api-key`/`x-goog-api-key` are replaced outright, and a request with
     *  none of the three gains `authorization: Bearer <key>`. Never applied
     *  when the #1884 re-sign arm owns the signature. Invalid values THROW
     *  (#1909 discipline). */
    apiKeyEnv?: string;
    /** #2336 lane credential override: NAME in the private summary-credential
     *  store (`billion-context.json.summary-credentials.json`) — same
     *  semantics as apiKeyEnv, for keys kept out of the environment. */
    credentialRef?: string;
    /** #3211: per-route estimator-calibration (k̂) policy. The learned k̂ is
     *  this route's billing reports ÷ local estimates — on a route that
     *  INFLATES its usage reports (relay markup, non-token accounting), the
     *  learned ratio is the inflation mark itself, and applying it to the
     *  decision meter pins usage into the pressure band (`nudge.maxContextLimitPct`)
     *  permanently, which bypasses growth-gate + cadence → high-frequency
     *  small-yield fold churn (#3211). Opt-in escape hatch applied at k̂
     *  PUBLICATION time — the learned ring stays raw and visible for audit:
     *  - `disabled: true` — never apply a learned factor on this route
     *    (decision meters run on the raw local estimate);
     *  - `max: <number>` — clamp the applied factor to ≤ max (e.g. `1` =
     *    allow deflation learning only, never inflation). Must be > 0 and ≤ 4
     *    (higher is inert anyway — the publication clamp already caps at 4).
     *  Invalid values reject the config load loudly (strict #1909 discipline). */
    calibration?: { disabled?: boolean; max?: number };
    /** #3376: idle prompt-cache keepalive overrides for this route (per-field
     *  deepest wins over the global `cacheKeepalive`; env still wins over
     *  both). See {@link CacheKeepaliveSettings}. */
    cacheKeepalive?: CacheKeepaliveSettings;
};
export type ProviderRoutes = Record<string, ProviderRoute>; // key = upstream URL prefix (the /bili/<this> string)

/** #3376: idle prompt-cache keepalive settings (Anthropic wire only, v1).
 *  While a session is idle, bili replays the EXACT last accepted upstream
 *  body (max_tokens=1, stream=false) at cadence ≈ TTL tier × ttlFactor so the
 *  upstream prefix cache survives user pauses. Verdict per ping:
 *  usage.cache_read_input_tokens > 0 → reschedule; 0 → stop (prefix dead);
 *  HTTP 429 → immediate stop; ≥3 consecutive other failures → stop.
 *  Configurable at two levels — global (config root `cacheKeepalive`) and
 *  per-provider (`providers[url].cacheKeepalive`) — merged per-field
 *  provider-wins by resolveCacheKeepalive (upstream src/cache-keepalive.ts, not shipped here); env BILI_
 *  CACHE_KEEPALIVE* wins over both. All fields optional; unset = default. */
export interface CacheKeepaliveSettings {
    /** Master switch. Default false (opt-in feature). */
    enabled?: boolean;
    /** Cadence factor applied to the TTL tier (default 0.9 → 5m tier pings
     *  every ~4.5 min, 1h tier every ~54 min). Must be in (0, 1]. */
    ttlFactor?: number;
    /** Max wall-clock keepalive after the LAST REAL request, ms (default
     *  86400000 = 24h). Beyond it the session disarms even if still hitting. */
    maxDurationMs?: number;
    /** Max simultaneously armed sessions (default 4; oldest armed evicted on
     *  overflow). */
    maxConcurrentPings?: number;
    /** Skip body tier detection and assume this TTL tier regardless of what
     *  cache_control breakpoints the snapshot carries (CPA-style proxies may
     *  re-stamp breakpoints downstream of bili, or strip them entirely). */
    assumeTtl?: "5m" | "1h";
    /** Arm even when the snapshot carries NO cache_control breakpoints at all
     *  (pairs with assumeTtl; without it the tier falls back to 5m). */
    armWithoutBreakpoints?: boolean;
    /** Absolute cadence in ms — wins over tier × ttlFactor and implies
     *  armWithoutBreakpoints. For environments where the effective upstream
     *  TTL is neither Anthropic tier (custom CPA proxies). */
    intervalMs?: number;
}

/** Per-model declaration under a provider route. `context` / `output` are the
 *  legacy fields; `compress` is the level-3 override (deepest, highest priority). */
export type ModelEntry = {
    context?: number;
    output?: number;
    /** Per-model compression overrides (level 3 of 3, wins over provider
     *  and global). See CompressSettings. */
    compress?: CompressSettings;
    /** #1884 level-3: this model bills against the CodeArts free quota —
     *  re-signed requests for it carry the signed `maas_type: benefit`
     *  header. `true` / `false` are explicit (false opts a default-set model
     *  out); unset falls through to the built-in fallback set
     *  (CODEARTS_BENEFIT_FALLBACK mirror). Env BILI_RESIGN_BENEFIT wins over
     *  this like every other knob. */
    benefit?: boolean;
    /** #3376 per-model idle-cache-keepalive override — the deepest config
     *  tier (env > model > provider > global) for that model's snapshots. */
    cacheKeepalive?: CacheKeepaliveSettings;
};

/** #5079: governs every prompt_cache_key BILI ITSELF writes to an egress body
 *  (chat-wire conversation-id stamping, Responses-wire identity injection).
 *  Keys the client/host sent are ALWAYS forwarded verbatim — this switch only
 *  gates bili's own emission. `"disabled"` (default since #5079) never writes
 *  one; many upstreams ignore or flat-out reject the field. `"auto"` is the
 *  pre-#5079 behavior (stamp on the internal plugin lane; inject toward
 *  api.openai.com on Responses); `"enabled"` injects/stamps wherever the code
 *  supports it. The #2645 A/B probe-and-remember ablation still withholds the
 *  key per origin+model once a real 400 proves rejection, in every mode. */
export type PromptCacheRouting = "auto" | "enabled" | "disabled";
export type UpstreamProxyMode = "auto" | "manual" | "direct";

export interface ResolvedModelEntry {
    entry?: ModelEntry;
    /** Set only on a non-exact (normalized) match: the operator's declared name. */
    declaredName?: string;
    /** True only when found via normalization rather than an exact name match. */
    viaNormalization?: boolean;
}

/** Per-model knobs a named recipe exposes to referencing chains. These are
 *  the same fields an inline external-summary target carried; defaults come
 *  from the chain expansion, not from here. */
export interface NamedProviderModel {
    contextWindow?: number;
    outputTokens?: number;
    stream?: boolean;
}

/** Dialing recipe on a NAMED providers-table key (pi/opencode idiom): the
 *  name maps to {baseUrl, api, credential, models}. Routing-inert by itself
 *  — same as every named entry without `bind` — and referenced by
 *  `compress.externalSummary.targets` ("glm/glm-4.9-flash"). Credentials are
 *  references only (env var name or secret-store name); a plaintext key in
 *  the config file is rejected by the unknown-key check, keeping the file
 *  non-secret (web GET echoes it verbatim). */
export interface NamedProviderRecipe {
    baseUrl: string;
    api: "anthropic" | "openai" | "responses" | "google";
    apiKeyEnv?: string;
    credentialRef?: string;
    models: Record<string, NamedProviderModel>;
}

/** File shape of ONE scheme's `resign` block (see FileConfig.resign). */
export interface ResignFileSettings {
    enabled?: boolean;
    passthrough?: boolean;
    credentialRef?: string;
}

/** Scheme-keyed re-sign policy: key = lowercase Authorization scheme
 *  (e.g. "sdk-hmac-sha256"). The built-in key resolves out of the box
 *  (defaults below); other body-covering schemes can be scoped their own
 *  `passthrough` opt-in without opening the built-in one. */
export type ResignSchemeMap = Record<string, ResignFileSettings>;
