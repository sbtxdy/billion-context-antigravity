import type { Config } from "acp-kernel";
import type { ProxyFallbackOptions } from "../upstream-proxy.js";
import type { ImageBillingMode } from "../image-tokens.js";
import type { CompressSettings } from "./compress-types.js";
import type {
    CacheKeepaliveSettings,
    NamedProviderRecipe,
    PromptCacheRouting,
    ProviderRoutes,
    ResignSchemeMap,
    UpstreamProxyMode,
} from "./route-types.js";

export type ProxyOptions = {
    port: number;
    host: string;
    upstream: string;
    /** #4571: set by the inline lane at boot (startInlineEngine) — true when
     *  these options belong to the in-process engine instead of a spawned
     *  proxy server. Downstream: the status panel appends " · inline", and
     *  #7791 picks the kernel's diagnostic sink (inline → bili.log only,
     *  server → tee logger). */
    inlineLane?: boolean;
    routes: ProviderRoutes;
    namedProviders?: Record<string, NamedProviderRecipe>;
    /** Global default upstream HTTP proxy. Per-URL `proxy` overrides this.
     *  Empty string explicitly disables environment/system proxy fallback. */
    proxy?: string;
    proxyMode?: UpstreamProxyMode;
    proxySource?: "bili-env" | "web-manual" | "config" | "auto" | "direct";
    proxyFallback?: ProxyFallbackOptions;
    /** Auxiliary-egress fallback (#1012): same shape as proxyFallback but its
     *  env tier is filled from the launcher-forwarded BILI_INHERITED_* vars.
     *  Consumed ONLY by the MITM blind-tunnel resolver — client-side aux
     *  traffic (MCP/web) regains the user's shell proxy, while model egress
     *  keeps the clean-env direct semantics (e1c6c92). */
    auxProxyFallback?: ProxyFallbackOptions;
    modelContextLimit: number;
    kernelConfig: Config;
    /** Global-level compression settings (level 1) — the tuning fields from the
     *  user-facing `compress` block, passed through for per-request resolution
     *  (provider = level 2, model = level 3). `injectTool` / `injectNudge` are
     *  the env-resolved booleans (honored globally only). */
    compress: CompressSettings & {
        injectTool: boolean;
        injectNudge: boolean;
    };
    promptCache: { routing: PromptCacheRouting };
    /** Wire-compat role map (global level; per-provider `compat.roles` overlays
     *  it per key). `{"developer":"system"}` rewrites developer→system on the
     *  forwarded body for upstreams without the developer role (#552). Empty =
     *  byte-for-byte transparent. `dropFields` (#1757): dot-separated
     *  plain-object key paths of client-fixed fields to strip before forward
     *  for strict-schema gateways that 400 on unknown fields; per-provider
     *  lists union onto it additively. Empty = byte-for-byte transparent. */
    compat?: { roles: Record<string, string> };
    /** #1455: how upstream stream failures are presented to the client on the
     *  anthropic/openai wire — "protocol" (default) = protocol-native error
     *  frames; "completion" = legacy synthesized-completion shape for hosts
     *  whose SDK cannot surface in-band errors. Env BILI_STREAM_ERROR_SHAPE
     *  wins over the file's compat.streamErrorShape. */
    streamErrorShape?: "protocol" | "completion";
    /** #4913: how the plugin chat pipe terminates an EXHAUSTED degenerate-turn
     *  retry — the second attempt after the continuation nudge (#732/#821)
     *  also ended with no usable output (thinking/echo only, clean stop). "error"
     *  (default) emits the #870 in-band stream error; "passthrough" passes the
     *  empty turn through as a normal completion (pre-#870). Only the chat
     *  pipe has this fatal branch — the proxy lane and the responses wire
     *  already pass this condition through, so the knob is a no-op for them.
     *  Env BILI_DEGENERATE_TURN wins over the file's compat.degenerateTurn. */
    degenerateTurn?: "error" | "passthrough";
    /** Global-level image billing mode (#767); per-provider route entries
     *  override it, env BILI_IMAGE_BILLING overrides both. undefined = auto
     *  (= pixels for every host since #1843). */
    imageBilling?: ImageBillingMode;
    /** #1843 L3: global per-image token ceiling; per-provider route entries
     *  override it, env BILI_IMAGE_TOKEN_CAP overrides both. Positive integer;
     *  undefined/unset = no cap. */
    imageTokenCap?: number;
    sessionHeader: string;
    log: boolean;
    debug: boolean;
    dumpSse?: string;
    passthrough: boolean;
    /** Where `passthrough` came from: "env" (ACP_PASSTHROUGH or --passthrough
     *  flag), "file" (config `passthrough: true`), or null (default off).
     *  Drives the #405 boot warning and the web panel's source display. */
    passthroughSource?: "env" | "file" | null;
    /** Legacy updater/advisory/announcements fields retained only for config
     *  parsing compatibility; the auto-update, advisory, release-notes, and
     *  remote-announcements subsystems were removed and are never run. */
    autoUpdate: boolean;
    autoRestartOnUpdate?: boolean;
    updateTag?: string;
    advisoryCheck?: boolean;
    releaseNotesCheck?: boolean;
    advisoryUrl?: string;
    releaseNotesUrl?: string;
    remoteAnnouncementsUrl?: string;
    logFile?: string;
    /** MITM transparent-proxy mode. When enabled, an HTTP CONNECT handler is
     *  attached so clients that only know how to set HTTP_PROXY (ZCode with a
     *  locked-in endpoint) can route through the proxy. Whitelisted model
     *  hosts are TLS-terminated locally and fed back into the same request
     *  pipeline; all other hosts are blind-tunnelled. */
    mitm: { enabled: boolean; domains: string[] };
    /** Mask non-public target hosts in proxy logs (#255, default on when
     *  omitted). Opt out for local debugging with env BILI_LOG_MASK_HOSTS=0
     *  or `maskHosts: false` (#897); credential masking stays on either way. */
    maskHosts?: boolean;
    /** Split Claude Code subagent requests into their own session id so they
     *  don't queue on the main session's lock (#970, default on). Two
     *  mechanisms, both gated by this switch: the agent-id header pair split,
     *  and header-less claude code traffic (VS Code build subagents, #4352)
     *  routed through the continuity-aware order resolver so a history-
     *  disjoint ride forks onto its own |sub lane while continuing main
     *  conversations keep the raw key. Opt out with env BILI_SUBAGENT_SPLIT=0
     *  or `subagentSplit: false` in the config file (env wins). */
    subagentSplit?: boolean;
    /** Split the Responses-wire lane keyed by the instructions fingerprint
     *  (Claude Code over /v1/responses; Codex root threads / older builds)
     *  when the instructions text changes AND the incoming history does not
     *  continue the tracked chain (default on). Opt out with env
     *  BILI_PERSONA_SPLIT=0 or `personaSplit: false` in the config file
     *  (env wins). */
    personaSplit?: boolean;
    /** Opt-in fork block-adoption (#629, default off). ANONYMOUS clients
     *  (prefix-affinity) that fork their history inherit the parent's
     *  fully-present compression blocks instead of restarting at zero.
     *  Identified resume-forks are NOT governed by this switch — they adopt
     *  blocks with resumeInheritance (#1834, default on).
     *  Enable with `forkAdoption: true` or env BILI_FORK_ADOPTION=1. */
    forkAdoption?: boolean;
    /** Simhash chain-alignment adoption (#2265, default ON). A client-side
     *  pervasive decorative rewrite (Trae re-stamps model tags on every
     *  assistant message after a model switch) breaks the exact hash chain;
     *  without this rung every request mints a fresh pfa-* session and
     *  re-folds the full history from zero. Chain-level similarity
     *  re-attaches the existing session and its compression state; the next
     *  request resolves by the exact fast path again.
     *  Disable with `affinitySimhash: false` or env BILI_AFFINITY_SIMHASH=0. */
    affinitySimhash?: boolean;
    /** Resume-fork inheritance (#1486, default ON). Identified clients that
     *  resume a conversation under a NEW client-provided session id (Claude
     *  Code --resume forks a fresh UUID while replaying the full transcript)
     *  would otherwise start at zero compression state and renumber refs from
     *  m00001, so the model's stale citations mis-hit renumbered messages.
     *  The proxy detects the resume by byte-exact full-history match against
     *  tracked chains and inherits the parent's ref assignments, its
     *  fully-present compression blocks (#1834: adopted together with this
     *  inheritance — losing them on resume meant the folded originals came
     *  back on the wire), and the derivedFrom lineage. Disable with
     *  `resumeInheritance: false` or env BILI_RESUME_INHERITANCE=0. */
    resumeInheritance?: boolean;
};

/** Shape of the optional JSON config file. All fields optional — the file is a
 *  pure override layer; anything unset falls through to defaults. */
export type FileConfig = {
    port?: number;
    host?: string;
    upstream?: string;
    /** Path to a legacy providers.json (backward compat). */
    providersPath?: string;
    /** Inline providers, same shape as providers.json. */
    providers?: Record<string, unknown>;
    /** #1295: declarable custom-wire model endpoints — one source feeding both
     *  the client claim gate and the proxy protocol classifier. */
    modelEndpointPatterns?: unknown;
    /** Global default upstream HTTP proxy (applied to all providers unless a
     *  per-URL `proxy` overrides it). `http://host:port`. */
    proxy?: string;
    modelContextLimit?: number;
    sessionHeader?: string;
    log?: boolean;
    debug?: boolean;
    dumpSse?: string;
    passthrough?: boolean;
    /** Legacy updater/advisory/announcements fields retained only for config schema compatibility. */
    autoUpdate?: boolean;
    autoRestartOnUpdate?: boolean;
    updateTag?: string;
    advisoryCheck?: boolean;
    releaseNotesCheck?: boolean;
    advisoryUrl?: string;
    releaseNotesUrl?: string;
    remoteAnnouncementsUrl?: string;
    upstreamProxy?: string;
    upstreamProxyMode?: string;
    logFile?: string;
    /** Global compression block (level 1 of 3). Holds the injection toggles
     *  (`injectTool` / `injectNudge`, honored globally) plus the tuning fields
     *  (see CompressSettings), overridden per-field by provider- and model-level
     *  `compress`. */
    compress?: CompressSettings & { injectTool?: boolean; injectNudge?: boolean };
    promptCache?: { routing?: string };
    /** #3376: global idle prompt-cache keepalive block (level 1 of 2);
     *  per-provider overrides live at `providers[url].cacheKeepalive`.
     *  Resolved by upstream src/cache-keepalive.ts (not shipped in this edition); env BILI_CACHE_KEEPALIVE* wins. */
    cacheKeepalive?: CacheKeepaliveSettings;
    /** MITM block (#2030: + handshakeTimeoutMs, was env BILI_MITM_HANDSHAKE_TIMEOUT_MS only). */
    mitm?: { enabled?: boolean; domains?: string[]; handshakeTimeoutMs?: number };
    /** Snapshot-render observability block. `shadow` (boolean, default true)
     *  computes the snapshot view on armed turns without using it — counters
     *  surface in the web panel; env BILI_SNAPSHOT_SHADOW wins (#3756). */
    snapshot?: { shadow?: boolean };
    /** Re-sign block (#1884), scheme-keyed: the key is the lowercase
     *  Authorization scheme (built-in: "sdk-hmac-sha256" — CodeArts APIG).
     *  `enabled: false` unloads the arm for that scheme (pre-resign rewrite
     *  behavior; env BILI_RESIGN=0 wins). `passthrough: true` opts into
     *  verbatim forwarding for requests signed with THAT scheme that cannot
     *  be re-signed (no credential) instead of the default local 403
     *  refusal (env BILI_RESIGN_PASSTHROUGH=1 wins) — scoping passthrough
     *  by scheme pins exactly which signature may tunnel. The model-level
     *  free-quota knob is NOT here — it lives at level 3:
     *  `providers.<url>.models.<name>.benefit: true|false` (env
     *  BILI_RESIGN_BENEFIT wins over the whole tree).
     *  `credentialRef` pins the dsh credentials-service ref used for
     *  re-signing instead of account-pool discovery (env BILI_CODEARTS_REF
     *  wins). */
    resign?: ResignSchemeMap;
    /** Set `false` to log real (non-public) target hosts instead of the
     *  `<private-host>` placeholder (#897; env BILI_LOG_MASK_HOSTS=0 wins). */
    maskHosts?: boolean;
    /** Set `false` to keep Claude Code subagents on the main session (#970;
     *  env BILI_SUBAGENT_SPLIT=0 wins). */
    subagentSplit?: boolean;
    /** Split the Responses-wire lane keyed by the instructions fingerprint
     *  (Claude Code over /v1/responses; Codex root threads / older builds)
     *  when the instructions text changes AND the incoming history does not
     *  continue the tracked chain (default on). Opt out with env
     *  BILI_PERSONA_SPLIT=0 or `personaSplit: false` in the config file
     *  (env wins). */
    personaSplit?: boolean;
    /** Opt-in fork block-adoption (#629): when an anonymous (prefix-affinity)
     *  client forks its history mid-conversation (edit / regenerate), the new
     *  session inherits the parent's compression blocks whose source content
     *  is fully present in the forked request, instead of restarting with
     *  zero compression state. Default false; env BILI_FORK_ADOPTION=1/0
     *  wins over the file. */
    forkAdoption?: boolean;
    /** Set `false` to disable simhash chain-alignment adoption (#2265,
     *  default ON; env BILI_AFFINITY_SIMHASH=0 wins over the file). */
    affinitySimhash?: boolean;
    /** Set `false` to disable resume-fork inheritance (#1486, default ON;
     *  env BILI_RESUME_INHERITANCE=0 wins over the file). */
    resumeInheritance?: boolean;
    /** Set `true` to enable body-content detection of the bili→bili chain
     *  awareness (#1086/#1421); OFF by default — by default only x-bili-hop drives
     *  chain recognition, since body scanning can false-positive on CCR/file-
     *  introduced text and model-echoed tags (#1683). Env BILI_CHAIN_CONTENT=1
     *  wins over the file. */
    chainContentDetection?: boolean;
    /** Set `true` to enable egress emission of the model-visible
     *  `<bili-chain …/>` checkpoint carrier (#1683, default OFF; env
     *  BILI_CHAIN_STAMP=1 wins over the file). Independent of
     *  chainContentDetection. */
    chainEgressStamp?: boolean;
    /** Set `true` to enable the sticky head-system anchor (#1085, default
     *  OFF; env BILI_STABLE_SYSTEM_ANCHOR wins). */
    stableSystemAnchor?: boolean;
    /** dsh client-lane settings — see {@link DshFileSettings}. The former
     *  `allowDshCompaction` escape hatch was removed (#3651); the one live key
     *  is `authoredCompaction` (#3723/#3901). Leftover removed keys stay
     *  recognized (no unknown-key warning) and are ignored with a deprecation
     *  note (warnRemovedDshAllowKey). */
    dsh?: Record<string, unknown>;
    /** Global wire-compat block. `roles` maps message roles to the role name
     *  upstreams accept (e.g. `{"developer":"system"}`) — applied to the
     *  final forwarded body for openai/responses requests (#552).
     *  `dropFields` (#1757): dot-separated plain-object key paths of
     *  client-fixed fields stripped from every forwarded body (strict-schema
     *  gateways that 400 on unknown fields); per-provider lists union onto it.
     *  `streamErrorShape` (#1455): "protocol" (default) presents upstream
     *  stream failures as protocol-native error frames; "completion" restores
     *  the legacy shape that delivered the failure text inside a synthesized
     *  successful completion. Env BILI_STREAM_ERROR_SHAPE wins over the file.
     *  `noCacheControl` (#2030): set `true` to stop stamping Anthropic
     *  cache_control marks entirely (env BILI_NO_CACHE_CONTROL wins).
     *  `keepResponseId` (#2030): set `true` to preserve previous_response_id
     *  on rebuilt Responses requests (env ACP_KEEP_RESPONSE_ID=1 wins). */
    compat?: { roles?: Record<string, string>; streamErrorShape?: string; degenerateTurn?: string; dropFields?: string[]; noCacheControl?: boolean; keepResponseId?: boolean };
    /** Global image billing mode (#767): "auto" | "pixels" | "bytes".
     *  Per-provider `imageBilling` overrides it; env BILI_IMAGE_BILLING wins
     *  over both. See ProviderRoute.imageBilling. */
    imageBilling?: string;
    /** #1843 L3: global per-image token ceiling (positive integer); per-route
     *  `imageTokenCap` overrides it, env BILI_IMAGE_TOKEN_CAP wins over both. */
    imageTokenCap?: number;
    /** Claude-native port override (#964/#1660): an explicit port for the
     *  claude lane — strict-port semantics (EADDRINUSE fails loud). Undefined
     *  (the default) means the lane's sticky zone port (ZONE_PORT_BASE base).
     *  Env BILI_CLAUDE_NATIVE_PORT wins over the file. */
    claude?: { nativePort?: number };
    /** Legacy `pi` configuration block retained only for config schema
     *  compatibility in Antigravity single-line mode (unused on Google
     *  `v1internal` routes). */
    pi?: Record<string, unknown>;
    /** Built-in opencode-lane inline switch (#3278 port, OPT-IN — default
     *  stays the spawned proxy, per owner decision on #4687): run the
     *  opencode lane's compression IN-PROCESS — no proxy server spawned.
     *  Enable with `true` (or BILI_OPENCODE_INLINE=1/on/yes/TRUE). Resolved
     *  env > file; an explicit inline choice beats an announced attach
     *  target (launcher-set BILLION_CONTEXT_PROXY/ATTACH); when unset the
     *  lane behaves exactly as before (attach/spawn). */
    opencode?: { inline?: boolean };
    /** Feature rollout (canary) block (#3062, resolved by upstream src/rollout.ts, not shipped here):
     *  per-feature overrides of the version's baked-in rollout plan
     *  (ROLLOUT_FEATURES). `installId` pins the bucketing identity instead of
     *  the auto-generated state-dir UUID (support/testing). Env
     *  BILI_ROLLOUT_<FEATURE>=0/1 (UPPER_SNAKE name) wins over everything,
     *  including `enabled`. */
    rollout?: Record<string, unknown>;
    /** Per-model billing prices for the web panel's spend/savings display
     *  (#4899): `billing.prices["<model id>"] = {input, output?, cacheRead?,
     *  cacheWrite?}` in $/Mtok. Overrides the models.dev registry snapshot;
     *  resolved through the same name matching. */
    billing?: Record<string, unknown>;
    /** Security posture block (#3373) — knobs that WIDEN a trust boundary
     *  live here so the exposure surface is auditable in one place.
     *  `adminRelay` (default false, fail-closed): allow an embedding host
     *  (dsh web today) to relay the ENTIRE /__bili/ admin surface — including
     *  config editing and credential writes, not just the read-only panel —
     *  through its own entry origin: the host registers a /__bili prefix
     *  route forwarding to the loopback proxy, so a browser on another
     *  machine opens the panel through the same origin it already reached
     *  the host by. The admin gate itself is unchanged: the relayed hop is a
     *  local non-browser client (loopback source + loopback Host + no
     *  Origin header), so #1538 DNS-rebinding protection holds verbatim.
     *  Enabling it means whoever can reach the host web entry can reach the
     *  admin surface — protect the entry (auth/reverse proxy) accordingly.
     *  File-only, no env var (#2030). */
    security?: {
        adminRelay?: boolean;
    };
     /** Native-hook attach behavior.
      *  `attachExternal` (#1335): set `true` to let native hooks attach to
      *  lifecycle-less listeners (a manually started `bili start` daemon — no
      *  session-lifecycle watchdog, outlives every session, often an older code
      *  version); default false → hooks self-manage and spawn their own armed
      *  session proxy instead (#1322). Env BILI_NATIVE_ATTACH_EXTERNAL=1/0 wins
      *  over the file.
      *  `attachLanePriority` (#2905): an ordered list of lane names whose live
      *  instances a hook may ride when NO instance of its own lane exists — each
      *  name becomes an attachable tier in list order, after the hook's own lane
      *  (always first) and before the user zone (manual `bili start`, the 8787
      *  global daemon), which is ALWAYS last among attachable candidates.
      *  Unlisted lanes stay non-attachable (#1225/#1232 isolation). Default [] =
      *  own lane → user zone → spawn; cross-lane attach stays opt-in because a
      *  foreign lane's MITM whitelist may not cover your providers (blind tunnel
      *  + tool 404s — the accident #2905 reports). File-only, no env var (#2030).
      *  `attachPolicy` (#2877): how a LANEd hook discovers an existing daemon
      *  when none of its own lane is running. "own-lane" (default) rides ONLY a
      *  same-lane daemon and otherwise spawns its own — it never falls back to a
      *  lane-less / user-zone / other-lane daemon (the manual `bili start` global
      *  that used to get ridden by every lane, #2877). "global-fallback" restores
      *  the pre-#2877 behavior (own lane first, then any compatible user-zone
      *  daemon). Env BILI_NATIVE_ATTACH_POLICY wins over the file.
      *  `attachUrl` (#2877): an explicit target origin (any URL, local or remote)
      *  to attach to instead of discovering; when set it overrides attachPolicy
      *  (the hook attaches only to that origin, else spawns). Env BILI_MCP_PROXY
      *  (also set by --origin) wins over this file value. */
     native?: {
         attachExternal?: boolean;
         attachLanePriority?: string[];
         attachPolicy?: "own-lane" | "global-fallback";
         attachUrl?: string;
     };
    /** Unified SQLite storage sidecar (#2671). `storage.unified` selects the
     *  whole-lane mode ("legacy" | "shadow" | "full"); env
     *  BILI_STORAGE_UNIFIED wins over this file value, absent/invalid falls
     *  back to "legacy". Resolved at store construction (lane boot) — hot
     *  edits apply on the next restart, not mid-session. */
    storage?: {
        unified?: string;
        /** NOTE: `storage.snapBase` (enabled/cohorts/cutEveryKUserTurns, the
         *  #5874 v2 snapshot-base plane) was RETIRED before merge (bc51c9445,
         *  ruling 7439) — replaced wholesale by the egress op-log plane,
         *  switched by `rollout.features.egressPlane`. A leftover `snapBase`
         *  key in your config is dead and ignored. */
        /** SQLite engine self-download (#2833): when unified storage is
         *  requested but neither builtin node:sqlite nor a host-installed
         *  better-sqlite3 exists, bili downloads a pinned N-API prebuilt at
         *  startup instead of degrading to legacy-only. Default true; env
         *  BILI_SQLITE_AUTO_DOWNLOAD wins. A cached copy is still used when
         *  this is false — the switch gates the network fetch only. */
        sqliteAutoDownload?: boolean;
        /** Storage backend selection (#3931, step 1 of the #3388 pluggable
         *  plan): "sqlite" (default, only real implementation today) or
         *  "mysql" (registered stub — step 2). env BILI_STORAGE_BACKEND
         *  wins; a non-sqlite selection logs one notice and stays on
         *  sqlite until the backend ships. */
        backend?: string;
        /** MySQL DSN for storage.backend="mysql" (#3388 step 2, #3931):
         *  mysql://user:pass@host:3306/db — consumed by the StorageBackend
         *  contract paths (export/replica/checkpoint). env BILI_MYSQL_DSN
         *  wins. The proxy hot path stays on sqlite until the step-3 async
         *  swap; the boot notice names that boundary. */
        mysql?: { dsn?: string };
        /** Phase 3 (#2960): "off" stops writing the legacy JSON envelope AND
         *  the per-session CCR content-store sidecar while storage.unified is
         *  "full" — the SQLite index (session row + ccr mirror) becomes the
         *  only persistent copy (reads were already unified-first; boot
         *  enumerates the index union). Ignored with a one-time warning under
         *  shadow/legacy, where the JSON file remains the sole source of
         *  truth. Env BILI_STORAGE_JSON_WRITER wins; default "on". Rollback =
         *  unset (JSON writing resumes; index-only sessions keep loading via
         *  the boot union, and replicas/restore re-materialize envelopes). */
        jsonWriter?: string;
        /** WAL reclamation cap for index.db-wal (#3250), in bytes. 0 (default,
         *  #7674) = unlimited: the engine does NOT truncate the WAL file after
         *  a checkpoint (it sits at its historical high-water mark; frames
         *  still converge via the periodic/flush PASSIVE checkpoints) — the
         *  pre-#7674 8 MiB default made the engine truncate the WAL internally
         *  after every completed checkpoint, an implicit floor-reclaim that no
         *  JS-side guard covers and that pulls the WAL out from under live peer
         *  connections sharing the sessions dir (#2671) — the #7156 damage
         *  shape. A POSITIVE value N: every completed checkpoint truncates the
         *  WAL back to N. NOT a per-session data quota — data lands in index.db
         *  as it is written. Env BILI_STORAGE_WAL_JOURNAL_SIZE_LIMIT_BYTES wins;
         *  a non-positive/non-integer value falls back to the file/default tier.
         *  Applied when the store opens (lane boot) — hot edits apply on the
         *  next restart. */
        walJournalSizeLimitBytes?: number;
        /** #3901/#3463: session retention window in days for the GC age
         *  sweep (archive + tombstone + CAS release). 0 disables; env
         *  BILI_STORAGE_ARCHIVE_AFTER_DAYS wins. Default 365. */
        archiveAfterDays?: number;
    };
    /** Network & timing knobs (#2030) — every field was an env-only variable
     *  before (BILI_*_MS / BILI_REPLAY_* family); env still wins when set.
     *  Resolved by src/knobs.ts. */
    network?: {
        /** Upstream fetch timeout (was BILI_UPSTREAM_TIMEOUT_MS; default 720000). */
        upstreamTimeoutMs?: number;
        /** First-byte budget for upstream fetches (BILI_UPSTREAM_FIRST_BYTE_MS; default
         *  720000 = upstreamTimeoutMs). Bounds request-sent → first-response-byte separately
         *  from the
         *  streaming idle budget, so a wedged upstream that accepts requests but never
         *  answers fails fast instead of silently eating the full 12-minute watchdog
         *  while the client times out first (#5904). */
        upstreamFirstByteMs?: number;
        /** Request watchdog budget (was BILI_REQUEST_WATCHDOG_MS; default 2× upstream timeout). */
        requestWatchdogMs?: number;
        /** Server keep-alive timeout (was BILI_KEEP_ALIVE_TIMEOUT_MS; default 5000). */
        keepAliveTimeoutMs?: number;
        /** Client-error backstop (was BILI_CLIENT_ERROR_BACKSTOP_MS; default 30000). */
        clientErrorBackstopMs?: number;
        /** Exposure log interval, 0 disables (was BILI_EXPOSURE_LOG_INTERVAL_MS; default 3600000). */
        exposureLogIntervalMs?: number;
        /** Preflight stream keep-alive hold, 0 disables (was BILI_STREAM_KEEPALIVE_MS; default 15000). */
        streamKeepAliveMs?: number;
        /** Preflight hold grace (was BILI_PREFLIGHT_HOLD_MS; default 30000). */
        preflightHoldMs?: number;
        /** #2383 emergency digest fold — when the payload's foldable mass exceeds the LLM fold
         *  path's coverage bound (16 rounds x 2 x 0.6 = 19.2x the window), every fold switches
         *  from an LLM summary call to a CPU-only structural digest (per-message ref/role/size
         *  plus a head fragment). DEFAULT OFF (owner decision 2026-11-22): to the downstream
         *  model the digest is a hard truncation — originals stay restorable via decompress, but
         *  the content is gone unless the client asks for it back. With the regime off, those
         *  payloads run the LLM fold ladder instead and may exhaust its budget into a fail-fast
         *  413. Env BILI_PREFLIGHT_EMERGENCY_DIGEST wins ("1"/"true" restores the #2383 regime). */
        emergencyDigest?: boolean;
        /** Max replay attempts on transient upstream errors (was BILI_REPLAY_RETRY_MAX; default 3). */
        replayRetryMax?: number;
        /** Replay backoff base delay (was BILI_REPLAY_RETRY_BASE_MS; default 1500). */
        replayRetryBaseMs?: number;
        /** Egress-side 429 throttle governor master switch (#4204; was env-only BILI_THROTTLE_429; default false,
         *  #6639/#5853). OFF by default: upstream 429s are forwarded to the client untouched — the host owns the
         *  retry decision — and bili only logs a warn per observed 429. Set true for accounts where host-driven
         *  retry loops would pin a shared concurrency-style provider limit: after consecutive upstream 429s,
         *  further sends to that origin+credential are then answered locally (429 + Retry-After, then a terminal
         *  424) instead of being forwarded. */
        throttle429Enabled?: boolean;
        /** Consecutive upstream 429s before the hold turns terminal — local 424 answers outside every known
         *  client-SDK retry set, so hosts stop re-driving (#4204; was env-only BILI_THROTTLE_429_MAX_CONSECUTIVE; default 5). */
        throttle429MaxConsecutive?: number;
        /** 429-hold backoff base delay in ms — exponential ×2 per consecutive 429, jittered, capped by
         *  throttle429MaxDelayMs (#4204; was env-only BILI_THROTTLE_429_BASE_DELAY_MS; default 2000). */
        throttle429BaseDelayMs?: number;
        /** 429-hold backoff ceiling in ms; also the probe cadence once the hold is terminal (#4204;
         *  was env-only BILI_THROTTLE_429_MAX_DELAY_MS; default 30000). */
        throttle429MaxDelayMs?: number;
        /** Hold granularity for marker-less upstream 429s (#5199; env BILI_THROTTLE_429_SCOPE; default "credential").
         *  "credential" — #5696's conservative default: any 429 without a recognized model marker holds the whole
         *  origin+credential (every model, every session on it). "model" — hold only the send's request model, for
         *  gateways fronting many independently-limited models behind one credential (LiteLLM/one-api/opencode.ai-style
         *  relays); requests without an identifiable model remain credential-wide, and recognized KeyRing markers keep
         *  their own semantics in both modes. */
        throttle429Scope?: "credential" | "model";
        /** Per-compress shrink steering factor in (0,1] (was BILI_MAX_SHRINK_PER_COMPRESS; default unset). */
        maxShrinkPerCompress?: number;
        /** Outbound proxy keep-alive ceiling, 0 for one-shot (was BILI_PROXY_KEEPALIVE_MAX_MS; default 55000). */
        proxyKeepAliveMaxMs?: number;
        /** Post-response close linger budget (#1982; was env-only BILI_POST_RESPONSE_LINGER_MS; default 5000). */
        postResponseLingerMs?: number;
        /** Opt-in plain-HTTP trust for private networks (#2984): when true, private hosts
         *  (RFC1918, 127/8, link-local, ULA, *.local/.lan/.internal) may be admitted over
         *  plaintext by the #2585 gates — agent-registry intake and the summary-endpoint
         *  guards. Default false: plaintext stays loopback-only. Public IPs/domains and
         *  CGNAT (100.64/10) remain refused regardless. Env BILI_ALLOW_PRIVATE_HTTP_PROVIDERS wins. */
        allowPrivateHttpProviders?: boolean;
        /** Per-request inbound wire byte budget (#3128; was hardcoded 100 MiB, now default 5 GiB).
         *  Env BILI_RECEIVE_BODY_BYTES wins. Also the threshold above which a decoded request
         *  consumes one of two shared large-decode admission slots. WebSocket lanes keep 100 MiB. */
        receiveBodyBytes?: number;
        /** Per-request DECODED byte budget after content-encoding expansion (#3128; default 10 GiB = 2x receive). Env BILI_DECODED_BODY_BYTES wins. */
        decodedBodyBytes?: number;
        /** Per-request rebuilt-outbound byte budget forwarded upstream (#3128; default 5 GiB). Env BILI_OUTBOUND_BODY_BYTES wins. */
        outboundBodyBytes?: number;
        /** Extra root-CA PEM bundle trusted by bili's OWN outbound upstream fetch (#3776): for security
         *  software doing HTTPS/encrypted-connection scanning (Kaspersky, enterprise DLP) or a corporate
         *  MITM proxy whose re-signed upstream cert Node's default trust rejects with
         *  SELF_SIGNED_CERT_IN_CHAIN. MERGED with Node's built-in roots, never replacing them.
         *  Env BILI_CA_FILE wins. */
        caFile?: string;
        /** #5000 item 2: per-upstream hard cap on the messages[] array length — a wire constraint no
         *  byte/token estimate expresses (the 26,903-message #5000 session cleared every size gate and
         *  died at the upstream). Per-UPSTREAM on purpose: default 0 = disabled; set it to your upstream's
         *  known limit and over-count bodies get an actionable 413 (restart / rewind) instead of a
         *  guaranteed upstream 400. Count only — it never folds. Env BILI_MAX_MESSAGES wins. */
        maxMessages?: number;
        /** #5794 item 2: cost band (decoded bytes) for the JSON.parse + normalization sweep AFTER
         *  decode; when re-enabled, a body above it is refused with an actionable 413 before the
         *  sweep, because any parseable body over 32 MiB is ≥ ~8M tokens — beyond every real model
         *  window. DISABLED by default for all lanes (#7426): on the re-send lanes (opencode/dsh
         *  re-send the entire raw ledger every turn and bili folds it) the raw inbound byte count
         *  is not a valid "beyond model window" proxy. 0 = no ingest cap (the default); set a byte
         *  value to re-enable. Env BILI_INGEST_BODY_BYTES wins. */
        ingestBodyBytes?: number;
    };
    /** Session persistence knobs (#2030) — was BILI_PERSIST_* env-only. */
    persist?: {
        enabled?: boolean;
        zstd?: boolean;
        debounceMs?: number;
        maxDelayMs?: number;
        tailTokens?: number;
        epermAlertThreshold?: number;
        epermAlertRepeatMs?: number;
    };
    /** Session pool & GC knobs (#2030) — was BILI_MAX_SESSIONS / BILI_SESSION_GC*.
     *  #2803 adds the bounded-startup warm-set and resident-cache budgets:
     *  `warmMax` caps how many most-recently-saved sessions boot hydrates
     *  before listening, `warmMaxBytes` its decoded-byte budget (a single file
     *  over the budget is never warmed), `residentMaxBytes` the soft target for
     *  estimated resident session bytes (the process-wide POOL ceiling — evicts
     *  whole cold sessions, active/in-flight state stays pinned), and
     *  `hardMaxBytes` the per-SESSION hard cap (#4788 D1-A): when ONE session's
     *  estimated resident weight exceeds it, the next request-end boundary
     *  force-drops its droppable fields back to disk — including sessions exempt
     *  from pool eviction. Surviving bytes re-materialize via narrow disk reads.
     *  Default: same value as `residentMaxBytes` above. */
    sessions?: {
        /** Relocate the sessions directory (where index.db, session JSON and
         *  the CCR content stores live) off a capacity-constrained drive —
         *  e.g. a Windows C: that cannot hold a growing index.db — without
         *  touching the shell environment. env BILI_SESSIONS_DIR wins (the
         *  #2030 override tier); absent/invalid falls back to the XDG data
         *  dir. Resolved in paths.sessionsDir() (the leaf every consumer
         *  imports); a value pointing at an existing FILE refuses to start
         *  loudly instead of silently falling back (that fallback would
         *  recreate the disk-capacity failure). Hot edits apply on the next
         *  restart, like every other path. */
        dir?: string;
        max?: number;
        warmMax?: number;
        warmMaxBytes?: number;
        residentMaxBytes?: number;
        hardMaxBytes?: number;
        gc?: { enabled?: boolean; maxAgeDays?: number; maxAgeDaysWithBlocks?: number; maxTokens?: number; intervalMs?: number };
    };
    /** Plugin-surface knobs (#2017). `snapshotCapBytes` caps the raw
     *  wire-history snapshot retained per plugin session for the public
     *  fork API — beyond the cap the session stops being forkable (409)
     *  instead of retaining an unbounded raw copy. Default 100 MiB; `0`
     *  disables retention entirely; env BILI_PUBLIC_SNAPSHOT_CAP_BYTES wins. */
    plugin?: { snapshotCapBytes?: number };
    /** Updater knobs (#2030) — was BILI_UPDATE_REGISTRY / BILI_UPDATE_CHECK_INTERVAL_MS.
     *  `staggerMinDelayMs`/`staggerMaxDelayMs` override the LOCAL base window of
     *  the #3619 staggered rollout (remote policy `default`/overrides still stack
     *  on top); both accept raw ms numbers OR human-readable duration strings
     *  ("15m", "2d", "1d12h" — #3619) in this file; `policyUrl` overrides the
     *  remote policy file URL (test seam — production stays pinned to the
     *  official repo). */
    update?: { registry?: string; checkIntervalMs?: number; staggerMinDelayMs?: number | string; staggerMaxDelayMs?: number | string; policyUrl?: string };
    /** Diagnostics & debug surface (#2030) — was ACP_DUMP_BODY / ACP_DUMP_REQ /
     *  ACP_RAW_DUMP_DIR / BILI_DUMP_4XX* / ACP_RENDER_NONE / ACP_NO_INJECT_TOOL /
     *  ACP_NO_COMPRESS_PROMPT / ACP_COUNT_TOKENS_PASSTHROUGH / ACP_COMPRESS_PROTOCOL. */
    diagnostics?: {
        dumpBody?: boolean;
        dumpReq?: boolean;
        rawDumpDir?: string;
        dump4xx?: boolean;
        dump4xxMaxBytes?: number;
        renderNone?: boolean;
        /** #3938 decision ②: arm the I1/I2 outbound-invariant judge as an L1
         *  advisory (warn-log violations, never blocks). Default true;
         *  BILI_INVARIANT_JUDGE=0/false disarms. */
        invariantJudge?: boolean;
        noInjectTool?: boolean;
        noCompressPrompt?: boolean;
        countTokensPassthrough?: boolean;
        compressProtocol?: string;
        /** #2412: retention bounds for debug dump dirs (dumps/, raw/, SSE dump dir) —
         *  oldest-first deletion when exceeded. Unset/0 = off (default). */
        maxTotalBytes?: number;
        maxAgeDays?: number;
        /** Private log retention (bili.log): target wall-clock hours kept before
         *  the hard byte budget trims the oldest sealed generation. Defaults 48 h
         *  and 256 MiB; env BILI_LOG_RETENTION_HOURS / BILI_LOG_BUDGET_BYTES win. */
        logRetentionHours?: number;
        logBudgetBytes?: number;
    };
    /** Fake-completion fallback tuning (#2030) — was BILI_FAKE_COMPLETION_RETRIES / BILI_FAKE_BUF_CAP. */
    fakeCompletion?: { retries?: number; bufCapBytes?: number };
    /** Codex compaction kill-switch (#2030) — was BILI_CODEX_COMPACT ("intercept" | "pass"). */
    codexCompact?: string;
    /** Auto-mode classifier local-forge switch (#2740) — env BILI_AUTO_MODE_FORGE. */
    autoModeForge?: { enabled?: boolean };
    /** pi/omp plugin tool-output guardrails (#3066) plus the proxy-side
     *  text-run stream guard (#3406 item 1). `bashTimeout` injects N
     *  seconds as the bash `timeout` when the model omits it — default 60
     *  (#3066 owner intent, re-affirmed #3366: unsupervised bash could hang a
     *  pi session for a whole day); 0 disables injection (pi-native).
     *  `maxOutputBytes` caps combined text tool output (default 50000, 0 = no
     *  cap). `repetition` disables the identical-call loop-breaker when false;
     *  the object form additionally accepts `enabled` (default true),
     *  `warn` (default 3, first warning threshold), `abort` (default 5,
     *  final-refuse threshold), and `recovery` (default false, opt-in
     *  graceful-termination mode). `textRunThreshold` is the
     *  single-codepoint repetition breaker over decoded model text (default
     *  200, 0 = off). Env BILI_GUARDRAIL_REPETITION (truthy/disabled, boolean
     *  only — object form is file-only); other guardrail env vars win over
     *  all. */
    guardrails?: {
        bashTimeout?: number;
        maxOutputBytes?: number;
        repetition?: boolean | { enabled?: boolean; warn?: number; abort?: number; recovery?: boolean };
        textRunThreshold?: number;
    };
    /** CCR retrieval TTL in ms (#2030) — was BILI_CCR_RETRIEVAL_TTL_MS (default 600000). */
    ccrRetrievalTtlMs?: number;
    /** Large-decompress temp-file cap (#2030) — was BILI_DECOMPRESS_TMP_CAP (default 50). */
    decompressTmpCap?: number;
    /** Image rescale egress pass on/off (#3400) — env BILI_IMAGE_RESCALE (default: on). */
    imageRescale?: boolean;
    /** #6003 phase 2: user-registerable egress body-rewrite plugins. Each entry:
     *  `{ id?, module, enabled?, priority?, match? }` where `module` is an ESM file
     *  (relative paths resolve against this config file's directory) whose default
     *  export is `{ id?, priority?, match?, timeoutMs?, transform(ctx) }`. File-only
     *  (no env tier); hot-reloaded via POST /__bili/config/reload. See
     *  upstream billion-context docs/configuration.md `egressTransforms`. */
    egressTransforms?: unknown;
};
