import type { Prompts } from "acp-kernel";
import type { IngestCleanConfig } from "../ingest-clean.js";
import type { BatchPruneConfig } from "../batch-prune.js";
import type { CompressAuditConfig } from "../compress-audit.js";

/** User-facing compression tuning. Configurable at three levels — global
 *  (config root `compress`), per-provider (`providers[url].compress`), per-model
 *  (`providers[url].models[model].compress`) — merged deepest-field-wins by
 *  {@link mergeCompress} (child covers parent, per field, not whole-object). Every
 *  field is optional; unset fields fall through to the kernel default. */
export type CompressSettings = {
    /** External summary chain — three-level like every other compress field
     *  (whole-chain replace at provider/model level, no sub-merge). File shape:
     *  references into the named providers table ("glm/glm-4.9-flash"),
     *  expanded at request-config time (see NamedProviderRecipe). */
    /** Effective context window used by the compression engine — this is the
     *  model's context size. It is the **denominator** the kernel uses for its
     *  usage ratio (`usage = tokens / modelContextLimit`); it is NOT a
     *  truncation cap. Accepts two forms:
     *  - **absolute** (`number`): exact token budget, e.g. `200000`.
     *  - **percentage** (`string` like `"70%"`): a fraction of the model's
     *    native window (from the built-in table / models.dev registry).
     *  When unset at every level, the default is the model's **native window**.
     *  Highest-priority source for the model limit; overrides the built-in
     *  table / registry and the legacy `modelContextLimit` / per-model
     *  `context`. See {@link resolveContextLimitValue}. */
    modelContextLimit?: number | string;
    /** Cap on the output-headroom reservation as a fraction of the context
     *  window: reserved = min(max_tokens, pct × window), so the kernel's
     *  nudge/truncate bands sit below (window − reserved). Accepts a ratio
     *  (0.25) or percent string ("25%"). Default: 0.25 (aligned with
     *  billion-context-pi #207). Set 0 to disable the reservation entirely;
     *  >= 1 restores the legacy full-capability reservation (input + a response
     *  using its ENTIRE output budget always fits — what strict backends like
     *  SGLang/vLLM enforce). A reply longer than the reservation overflows
     *  once; the overflow self-heal recovers it next turn (#896). Negative or
     *  unparseable values reject the whole compress block. Anthropic wire is
     *  exempt (its input limit is enforced independently of max_tokens). */
    outputHeadroomMaxPct?: number | string;
    /** Context usage percentage that triggers forced compression nudges
     *  (bypasses growth-gate + cadence). Accepts a ratio (0.75) or percent
     *  string ("75%"). Maps to kernel `nudge.maxContextLimitPct`. */
    maxContextLimit?: number | string;
    /** Context usage percentage that triggers emergency truncation of large
     *  tool outputs. Accepts a ratio (0.95) or percent string ("95%"). Must
     *  be >= maxContextLimit. Maps to kernel `nudge.emergencyThresholdPct` +
     *  `truncate.threshold`. */
    emergencyThresholdPercent?: number | string;
    /** Nudge growth magnitude in tokens — a compression nudge fires roughly
     *  every time this many tokens become compressible. Flattens the kernel's
     *  adaptive band to a fixed step (sets both `nudge.growthFloor` and
     *  `nudge.growthCap`). */
    nudgeGrowthTokens?: number;
    /** Minimum context usage fraction (`0..1` or `"0%".."100%"`) required
     *  before non-pressure routine nudges (growth-band T1/T2/T3) may inject.
     *  Explicit `0` or `"0%"` disables the floor (deepest level wins). Never
     *  gates `maxContextLimit` (`OVER-LIMIT`) or `emergencyThresholdPercent`
     *  (`EMERGENCY`). Maps to kernel `nudge.minRoutineUsagePct`. */
    nudgeMinUsage?: number | string;
    /** Backoff multiplier (`>= 1`) applied to the non-pressure routine growth
     *  floor while a prior nudge remains unanswered (`lastNudgeShownTokens > 0`).
     *  Explicit `1` disables backoff (deepest level wins). Resets automatically
     *  on compression; never gates pressure-band nudges. Maps to kernel
     *  `nudge.ignoredGrowthBackoffMultiplier`. */
    nudgeIgnoredBackoff?: number;
    /** #3211: minimum reclaimable tokens a pressure-band nudge must have to
     *  fire (usage already ≥ `maxContextLimit`). Default when unset at every
     *  level: `max(5000, context limit × 1%)`. On routes whose decision meter
     *  runs inflated (k̂ amplification, #3211), raising this (e.g. 50000) stops
     *  the "fold a little each time we hit the line" churn: sub-floor pending
     *  batches suppress the nudge (logged; truncate.threshold remains the
     *  safety valve) so growth accumulates until one batch big enough to push
     *  usage out of the band. An explicit 0 restores the legacy any-pending
     *  behavior. Maps to kernel `nudge.minPressureBenefitTokens`. Deepest
     *  level wins PER FIELD across global → provider → model, like every
     *  other compress field. */
    minPressureBenefitTokens?: number;
    /** Phantom-pressure guard: when the decision meter for this round is a
     *  LOCAL ESTIMATE rather than a billing sample (the host passed no usage
     *  report — e.g. right after an aborted turn or a short cache TTL that
     *  voided sample delivery), the pressure band (usage ≥ maxContextLimit /
     *  emergency threshold) defers its nudge one round instead of firing
     *  EMERGENCY/OVER-LIMIT rewrites off a char-bound reading that
     *  structurally runs ~3x billed. The very next request carries a fresh
     *  billing report, so deferring costs at most one round; the hard
     *  overflow backstops stay armed either way. Billed readings keep
     *  byte-identical behavior and non-pressure tiers are unaffected.
     *  Default true; set false to restore estimate-driven pressure injection.
     *  Maps to kernel `nudge.requireUsageSampleForPressure`. Deepest level
     *  wins PER FIELD, like every other compress field. */
    requireUsageSampleForPressure?: boolean;
    /** #5865 estimate-hold backstop: how many CONSECUTIVE rounds with an
     *  estimate-grade meter reading (no billing sample) may hold the
     *  pressure-band injection before it falls back to firing on the estimate
     *  anyway. Bounds the #5860 phantom-pressure hold so an upstream that
     *  NEVER reports usage (anonymous zero-baseline / silent-backend sessions,
     *  where the local estimate is the only pressure signal) cannot starve its
     *  automatic compression forever. Default 2 (covers the aborted-turn +
     *  follow-up ghost windows while capping starvation at two missed rounds);
     *  0 disables the hold entirely. Maps to kernel
     *  `nudge.maxEstimateHoldRounds`; only consulted while
     *  requireUsageSampleForPressure is on. Deepest level wins PER FIELD, like
     *  every other compress field. */
    maxEstimateHoldRounds?: number;
    /** Per-tier nudge growth thresholds in tokens (#2376): independent token
      *  trigger sizes for the T1/T2/T3 mass paths, e.g. keep T1 aggressive for
      *  long tasks while letting T2 distill earlier/later. Each UNSET tier
      *  falls back to the derived default (T1 = `nudgeGrowthTokens`, T2/T3 =
      *  `nudgeGrowthTokens` × the kernel's 1.5 multiplier), so an absent or
      *  empty object is fully backward compatible with the unified value.
      *  Maps to kernel `nudge.tierGrowthTokens` (acp-kernel >= 0.0.108).
      *  Deepest level wins PER FIELD across global → provider → model. */
    tierNudgeTokens?: { t1?: number; t2?: number; t3?: number };
    /** #2228: model-decided nudge timing. When true, an armed tier-1 (gentle)
     *  nudge first asks the model — over the session's already-cached prefix,
     *  in a short side call with no tools tail — whether compressing NOW is
     *  net-beneficial for the current task. A strict-JSON "yes" (optionally
     *  naming a span) injects an explicit directive with a program-finalized
     *  range; "no", a malformed answer, or a timeout injects nothing this
     *  round. After 3 consecutive hard failures the next arm falls back to
     *  the legacy advisory nudge once and resets (self-healing). Emergency /
     *  over-limit nudges and tier-2/3 distillation bypass the decision
     *  entirely. Host-only (not passed to the kernel); off unless explicitly
     *  enabled at some level. */
    nudgeModelDecided?: boolean;
    /** #2228: output budget (tokens) of the decision side call. Default 200
     *  (same ceiling class as SIDE_REQUEST_MAX_TOKENS). Must be > 0. */
    nudgeDecisionMaxTokens?: number;
    /** #5683: forbid UNPROMPTED model-initiated compression. When true at some
     *  level, a compress call is refused unless a compression nudge actually
     *  reached the model in the current turn (post-gate delivery fact: the
     *  round's nudgeOutcome was "injected" — advisory, decide-directive and
     *  emergency injections all arm it; loop rounds within the same turn keep
     *  the arm, the next un-nudged turn disarms). Refusal sends the model an
     *  error receipt instead of folding. bili's own overflow backstop folds
     *  (preflight/auto-fold, no model call involved) are exempt — availability
     *  is unaffected. Host-only (not passed to the kernel); off unless
     *  explicitly enabled at some level. Deepest level wins PER FIELD across
     *  global → provider → model, like every other compress field. */
    requireNudge?: boolean;
    /** #5683: forbid OUT-OF-BOUNDS model-initiated compression. When true at
     *  some level, every submitted range must stay within what bili currently
     *  recommends folding — the same live compressible set the nudge text and
     *  acp_status show (this request's prepare-time offer when present, else a
     *  live recompute; viable + dead-ref + minCompressRange filters). Judgment
     *  is by COVERAGE, not equality: subdividing a recommended span into
     *  smaller chunks passes, and messages already folded into active blocks
     *  (refolds updating an existing summary) are exempt. A range carrying any
     *  other live message is refused whole with an error receipt naming the
     *  offending span(s). Host-only; off unless explicitly enabled at some
     *  level. Deepest level wins PER FIELD across global → provider → model. */
    requireRecommendation?: boolean;
    /** #7318: the model-visible "fold more" recommendation in the SUCCESS
     *  compress receipt — the remaining-offer range list (with the one-call
     *  hint) after a partial fold, and the "Uncovered history remains" audit
     *  note, which fires at most once per nudge-injection cycle (#6522). When
     *  false or absent (DEFAULT) the success receipt carries no fold
     *  recommendation at all: only the verbatim "No compressible ranges
     *  remain" stop signal when the offer is genuinely exhausted (and honest
     *  silence while material uncovered mass remains, #4331). Off by default
     *  because per-receipt re-recommendation drove models into endless fold
     *  loops against explicit user stop requests (#7318: 200+ folds in one
     *  night; #6522/#5872 same family), each fold rewriting the context
     *  prefix and re-billing the prompt-cache tail. The per-turn growth nudge
     *  (KDD #8, `compress.injectNudge`) is a separate channel and is NOT
     *  affected by this knob. Host-only (never passed to the kernel); opt-in.
     *  Deepest level wins PER FIELD across global → provider → model, like
     *  every other compress field. */
    postComPressTail?: boolean;
    /** Trailing messages never offered for compression
     *  (kernel `preserveRecentMessages`). */
    preserveRecentMessages?: number;
    /** Token budget reserved for recent messages (kernel `preserveRecentTokens`). */
    preserveRecentTokens?: number;
    /** Minimum compressible range size, in CHARACTERS (not tokens); smaller
     *  ranges are skipped. English/code averages ~4 chars per token, CJK
     *  ~1-2 chars per token, so the same number is ~4× more permissive for
     *  English text than a token-based reading. Maps to kernel
     *  `compress.minCompressRange` (default 5000 chars). */
    minCompressRangeChars?: number;
    /** Deprecated alias of {@link minCompressRangeChars} kept for backward
     *  compatibility. When both keys are set at the same level the new name
     *  wins; across levels the deeper level wins regardless of which name it
     *  uses. */
    minCompressRange?: number;
    /** Retention caps for engine state that lives INSIDE session.metadata and
     *  is therefore rewritten as one `metadata_json` blob on every save.
     *  `cacheLedgerLinesMax` bounds the per-request cache-ledger `lines`
     *  window (the text report shows at most 512; `linesOmitted` still counts
     *  the truncated prefix, so the report stays truthful). Left unbounded, a
     *  marathon session reached 39,448 lines / 16.7 MiB and every save wrote a
     *  ~29 MiB row. Default 0 (unlimited); a positive value enables the cap. Env tier
     *  BILI_CACHE_LEDGER_LINES_MAX (read at import — restart to change). */
    cacheLedgerLinesMax?: number;
    /** Cap on the persisted fold alignment backbone (`foldAnchorOrder` /
     *  `foldPositions` / `foldAnchors`): the full-pass id order kept for
     *  positional alignment, oldest dropped beyond the cap. The backbone is
     *  rewritten wholesale on every save, so this cap is a direct per-save I/O
     *  cost (~4.6 MB of metadata at 32768 ids on a 1400-block session);
     *  dropped head entries are historically re-derivable. Default 32768,
     *  minimum 1024. Env tier BILI_FOLD_MAX_ORDER (read at import). */
    foldMaxOrder?: number;
    /** Longest appended tail (in wire messages) still eligible for the
     *  clean-resend fast path: when the incoming history is the previous
     *  aligned window plus at most this many new messages — and the previous
     *  full pass recorded no claims/reaps and the same covered-but-off-wire id
     *  set — the reconcile rolls the backbone forward instead of walking the
     *  whole wire (a 78k-message steady-state turn spent 3.2 s in the ladder).
     *  Default 512; raise only if a client appends bigger batches per turn.
     *  Env tier BILI_FOLD_FAST_RESEND_DELTA (read at import). */
    foldFastResendDelta?: number;
    /** Hard character cap on ONE generated summary; longer replies are
     *  rejected whole by the kernel and the external-summary executor. Maps to
     *  kernel `compress.maxSummaryLength` (default 20000; 0 = unbounded).
     *  #3635: external summarizers are told this exact cap up front. */
    maxSummaryLength?: number;
    /** Character floor for generated summaries; shorter replies are rejected
     *  whole. Maps to kernel `compress.minSummaryLength` (default 50;
     *  0 = disabled). #3635. */
    minSummaryLength?: number;
    /** Enable multi-tier (T2/T3) distillation (kernel `tiers.enabled`). */
    tiers?: boolean;
    /** Tool-name patterns whose LATEST tool-call + paired result are never
     *  compressed (kernel `protectedLatestTools`, acp-kernel >= 0.0.80).
     *  Built for cumulative-snapshot tools (e.g. a client's todo/task list):
     *  every newer result supersedes the older ones, so only the newest
     *  instance is the source of truth — protecting ALL of them (via
     *  `protectedTools`) would make that tool's history grow unboundedly,
     *  while protecting the LATEST keeps the live snapshot in context and
     *  lets every superseded instance fold normally. Patterns match by exact
     *  tool name or `*` glob (e.g. `"todo_list"`, `"todo*"`); a pattern
     *  containing `/` matches the canonical skill path instead — skill loads
     *  project to `skill/<name>` on every client (#1947) — and protects the
     *  latest instance PER path (`"skill/*"` keeps the newest load of every
     *  skill, not just one). Protection is a HARD exclusion: neither
     *  suggested nor explicit compress ranges can cover the latest instance.
     *  Deepest level wins (global → provider → model), whole-array replace.
     *  Default: none — opt in per client/agent, since tool names are
     *  client-specific. */
    protectedLatestTools?: string[];
    /* (durable virtual paths) dsh lanes project their durable-state TEXT
     *  carriers to `durable/<name>` identities (#2446 family: skill catalog,
     *  mcp catalog, agents-md baseline, runtime-context snapshot), so the
     *  same pattern machinery governs them: `"durable/*"` keeps the LATEST
     *  instance of every carrier (all four are cumulative snapshots — the
     *  older catalogs/baselines fold away). The agents-md carrier is the one
     *  exception to "one identity per carrier": its mid-session REVISIONS
     *  (`Updated|Additional instructions from:` / `Instructions removed:`)
     *  project to `durable/agents-md-update/<path>` so a revision can never
     *  demote the multi-file baseline it does not fully carry — latest-per-
     *  path there means "the newest revision of EACH touched file" (#2447).
     *  Default when nothing is configured: `durable/*` latest-per-identity in
     *  `protectedLatestTools` (pi-reference single-live-copy semantics —
     *  skill/MCP visibility can never be lost, superseded snapshots
     *  fold). */
    /** Tool patterns whose tool-calls AND paired results are NEVER
     *  compressed — every instance, full history (kernel `protectedTools`,
     *  hard exclusion: matching refs render as `BLOCKED`, so neither suggested
     *  nor explicit compress ranges can cover them; applies identically in
     *  both compression modes and on every wire). Built for low-frequency,
     *  high-value tools whose instances are INDEPENDENT content rather than
     *  cumulative snapshots (e.g. opencode/pi `skill` loads, one-shot
     *  references): each load carries unique information that no later result
     *  supersedes, so folding older loads loses it permanently (#1109).
     *  ⚠ Trade-off (#639 rationale): protecting ALL instances of a chatty or
     *  cumulative-snapshot tool makes its history grow unboundedly — use
     *  `protectedLatestTools` for those instead. Patterns match by exact
     *  tool name or `*` glob (e.g. `"skill"`, `"skill_*"`); a pattern
     *  containing `/` selects skills by name on every client (#1947): skill
     *  loads project to `skill/<name>`, so `"skill/release-orchestrator"`
     *  protects each load of that one skill and `"skill/review-*"` glob-
     *  matches within the name segment (`*` never crosses `/`).
     *  Deepest level wins (global → provider → model), whole-array replace.
     *  Default: none — opt in per client/agent, since tool names are
     *  client-specific. */
    protectedTools?: string[];
    /** User-message text substrings that are NEVER compressed (kernel
     *  `Config.isMessageProtected` hook). Built for long-lived agent sessions:
     *  the current task prompt is often NOT the last user message (tool-result
     *  / image user messages follow it), so the kernel's last-user protection
     *  does not cover it. Once folded, a stale earlier user message can remain
     *  as the only raw user turn and the model may resume that old task.
     *  Hosts mark the current task with a stable literal (e.g. "【本轮消息】")
     *  and list it here. Matching is literal substring on user-role text
     *  messages; empty array is rejected; deepest level wins, whole-array
     *  replace. */
    protectedUserPatterns?: string[];
    /* (durable virtual paths) any pattern whose first path segment is
     *  `durable` takes over the whole durable policy for that lane
     *  (whole-identity takeover): bili attaches only the identity
     *  classifier and injects NO default — e.g. `"durable/agents-md"`
     *  protects just the workspace baseline while skill/mcp catalogs fold
     *  normally. Note the agents-md revisions carry their own identity, so
     *  that exact pattern leaves them foldable; add
     *  `"durable/agents-md-update/*"` (or use `"durable/*"`) to keep the
     *  whole family. Unregistered lanes get no projection at all. */
    /** Tool-name patterns EXCLUDED from the soft-protected recent zone —
     *  matching tool results inside the recent zone become compressible
     *  immediately instead of aging out first (kernel
     *  `neverPreserveRecentTools`, acp-kernel >= 0.0.92). The kernel default
     *  is `["decompress", "search_context", "read", "bash"]`: read/bash are
     *  the largest reclaimable mass, so fresh results SHOULD re-enter the
     *  foldable pool right away. Removing a pattern (recommended: only
     *  `read`, → `["decompress", "search_context", "bash"]`) keeps freshly
     *  read files inside the recent zone so batch-read workflows stop hitting
     *  the fold→re-read death loop (#1198/#1277) — the results age out of the
     *  zone by position later instead of being pinned forever (unlike
     *  `protectedLatestTools`). Keep `decompress`/`search_context` excluded:
     *  re-including them pins just-restored blocks in the recent zone where
     *  they become unreclaimable — a different disease (#1277 owner note).
     *  ⚠ Empty array `[]` is VALID and excludes nothing (max-protection
     *  escape hatch); unlike `protectedTools`/`protectedLatestTools` an empty
     *  array is not rejected. Unset → kernel built-in default list. Patterns
     *  match like kernel tool patterns (exact name or `*` glob). Deepest
     *  level wins (global → provider → model), whole-array replace. */
    neverPreserveRecentTools?: string[];
    /** Tool-name patterns REMOVED from the effective recent-zone exclusion
     *  list — the positive-facing knob: "protect these tools in the recent
     *  zone" without restating the built-in list (kernel
     *  `preserveRecentTools`, acp-kernel >= 0.0.93). Effective exclusion =
     *  `(neverPreserveRecentTools ?? kernel built-in) minus
     *  preserveRecentTools`, so the #1198/#1277 batch-read fold→re-read
     *  remedy is a one-entry `[
     *  "read"]` that keeps following built-in list evolution — no hand-copied
     *  list to go stale. Composable with an explicit `neverPreserveRecentTools`
     *  (subtraction applies to it too). Unset/empty = no subtraction — NOT
     *  the protect-everything hatch (that is `neverPreserveRecentTools: []`).
     *  Patterns match like kernel tool patterns (exact name or `*` glob).
     *  Deepest level wins (global → provider → model), whole-array replace. */
    preserveRecentTools?: string[];
    /** Emit 📦/❌ ACP visibility markers after proxy tool executions
     *  (compress / decompress / search_context / acp_status) — both the marker
     *  line streamed to the client and the marker message re-injected into
     *  rebuilt history. `false` suppresses them entirely, for deployments where
     *  models imitate or narrate around the markers (#862). Default `true`. */
    visibilityMarkers?: boolean;
    /** #4313 (PR #5236; default-on follow-up): stamp each message with its
     *  immutable local time-of-occurrence and render it in the <acp> tag
     *  (`time="..."`) — DEFAULT ON since the leak-audit follow-up: stamps are
     *  deterministic render inputs, so on-by-default costs nothing beyond ONE
     *  frozen-prefix rewrite per active session at the enabling restart.
     *  Set `false` to reproduce the pre-#4313 wire bytes exactly (no time
     *  attribute, original prompt texts, no fingerprint span). The env override
     *  BILI_MESSAGE_TIMESTAMPS wins over this file value (any defined non-"0"
     *  value enables it; "0" forces pre-feature bytes even against an explicit
     *  true). Resolved ONCE per proxy instance at engine creation (#394
     *  single-instance assumption — no per-session fork), so changing it
     *  mid-run requires a restart; storage stamps are written regardless of the
     *  flag, so opting in later renders full history times. Global level only
     *  (provider/model overrides are ignored for display, mirroring how the
     *  gate flows into one shared CompressionCore). NOTE:
     *  tests/preload-test-env.mjs pins the display gate OFF for the suite,
     *  keeping byte-comparing baselines on pre-feature wire bytes. */
    messageTimestamps?: boolean;
     /** Force preflight summarization calls to use streaming (SSE) instead of
      *  the default non-stream call (#2133). The error-driven self-learn flag
      *  (`session.metadata.preflightStreamSummary`) fires on any 400 from a
      *  NON-STREAMING summary attempt (#2494: the shape is the detector —
      *  originally only "stream … true" wording was recognized) and on a
      *  first-hit gateway timeout (Cloudflare's HTTP 524 / 504), so most
      *  stream-mandating upstreams now self-heal in one round-trip. Set this
      *  where a gateway cuts long non-streaming completions with a status the
      *  learn path cannot see, or simply to skip the one probe round-trip —
      *  every preflight summary call then streams from the first attempt.
      *  Deepest level wins (global → provider → model), so it can be
     *  scoped to just the affected route; unset = legacy behavior (non-stream
     *  first, learn on 400). No-op on the Google wire (its summary calls are
     *  always streamed via :streamGenerateContent). */
    streamSummary?: boolean;
    /** Override the kernel's compression prompt text (compressPhilosophy /
     *  howToCompressRules / tier2DistillRules / tier3CondenseRules). All four
     *  fields are LOAD-BEARING: the kernel rules were tuned in production and
     *  overriding them can degrade summary quality (lost paths / signatures /
     *  decisions → broken retrieval). Ignored unless `acknowledgePromptsRisk`
     *  resolves to `true` after the merge (the flag merges independently,
     *  deepest defined level wins — no co-location with this block required).
     *  Same three-level merge as the other
     *  fields, but the object is merged via kernel `resolvePrompts` (non-string
     *  fields silently dropped), not a raw pass-through. */
    prompts?: Partial<Prompts>;
    /** Must be true for `prompts` overrides to take effect. Acknowledges the
     *  summary-quality risk documented on `prompts`. */
    acknowledgePromptsRisk?: boolean;
    /** Named prompt pack (kernel pack registry): a curated surface preset —
     *  tool descriptions, system-prompt sections, nudge sections — resolved
     *  from [project `./.billion-context/packs` > user `<configDir>/packs` >
     *  builtin (`default`, `lean`)]. Deepest-wins like every other field;
     *  unknown names fall back to the identity surface. Kernel >= 0.0.66. */
    promptPack?: string;
    /** Instant tool-result absorption (kernel absorb API, acp-kernel >= 0.0.54).
     *  When `enabled`, eligible large tool results carry a forced [ACP absorb]
     *  instruction and the model distills them via the injected `absorb` tool;
     *  the original output is then hidden from every wire view until the next
     *  fold round (and its token cost is netted out of usage credits, like
     *  compress). Maps to kernel `Config.absorb`. Off unless explicitly
     *  enabled at some level. NOT supported on Responses marker/text-protocol
     *  routes (no native tool surface there). */
    absorb?: {
        /** Enable absorb for this scope. Absent/false = off (kernel semantics). */
        enabled?: boolean;
        /** Tool results smaller than this many tokens never get the absorb
         *  instruction (kernel default 1000). */
        minToolTokens?: number;
        /** Only emit instructions once context usage reaches this fraction of
         *  the model window (kernel `contextThresholdPct`). Accepts a ratio
         *  (0.5) or percent string ("50%"); 0 = size gate alone (kernel
         *  default). */
        contextThresholdPct?: number | string;
        /** Tool names whose results are never absorbable (glob-suffix
         *  patterns, e.g. "read"). Kernel default: none. */
        excludeTools?: string[];
        /** Rename the wire tool (default "absorb"). Must stay unique against
         *  the client's own tool names or the agent will call its own tool. */
        toolName?: string;
        /** [#3402] When true (default), only image-bearing tool results are
         *  absorb candidates and they bypass minToolTokens; false restores the
         *  old behavior of marking any result ≥ minToolTokens. */
        mediaOnly?: boolean;
    };
    /** [#5765] Block-lifecycle tools (kernel `Config.blockOps`,
     *  acp-kernel >= 0.0.194): acp_retire / acp_restore move compressed
     *  blocks out of (back into) the resident view; acp_rewrite replaces a
     *  block's stored summary with supplied text. When `enabled` the three
     *  tools are advertised, injected and prompted for; when off (default)
     *  they are absent from every surface and a stray call gets a
     *  "not enabled" receipt. Off unless explicitly enabled at some level.
     *  Merged sub-field-wise across the three levels like `absorb`. */
    blockOps?: {
        /** Enable the block-lifecycle tools for this scope. Absent/false = off. */
        enabled?: boolean;
    };
    /** [#1097] Kernel CCR content store (kernel `Config.ccr`, acp-kernel
     *  0.0.84). When `enabled`, oversized tool results (>= minToolTokens) are
     *  ID-referenced at arrival by the kernel's ccr-store node (prune →
     *  ccr-store → absorb): the wire keeps a deterministic `[acp-stored` …
     *  placeholder and the original goes into the session's kernel
     *  `MessageContentStore`, retrievable via the injected retrieve tool.
     *  Lossless by default — a retrieve not made costs one cheap tool call,
     *  whereas a distilled-away detail is gone for good. ID-reference wins
     *  over absorb (kernel ordering). Off unless explicitly enabled at some
     *  level. Merged sub-field-wise across the three levels like `absorb`. */
    ccr?: {
        /** Enable CCR for this scope. Absent/false = off (kernel semantics). */
        enabled?: boolean;
        /** Tool results smaller than this many tokens stay verbatim
         *  (kernel default 4000). */
        minToolTokens?: number;
        /** Tool-name patterns (glob suffix allowed) never CCR-stored
         *  (kernel default: none). */
        excludeTools?: string[];
        /** Rename the retrieve tool (default "acp_retrieve"). Must stay unique
         *  against the client's own tool names. */
        toolName?: string;
        /** Max characters for the placeholder head/command preview (kernel
         *  default 96). */
        maxHeadChars?: number;
        /** Exempt error/failed tool results from placeholder replacement
         *  (kernel default false). */
        exemptErrors?: boolean;
        /** Placeholder preview format: "head" or "structured" (kernel default "head"). */
        previewMode?: "head" | "structured";
        /** Max characters for structured preview body (kernel default 600). */
        maxPreviewChars?: number;
        /** Max lines for structured preview body (kernel default 12). */
        maxPreviewLines?: number;
        /** Max tokens returned inline by acp_retrieve before spilling to file export (kernel default 4000). */
        retrieveInlineTokens?: number;
    };
    /** [#1336] Planning-aware retrieval: when `planAware` is true,
     *  search_context re-ranks its candidate blocks against the session's
     *  current todo/task state (the latest protectedLatestTools snapshot in
     *  context plus the most recent user turn) and appends a short steering
     *  section to the result. Pure host-side policy — the kernel's lexical
     *  candidate surface, the content store, folding and injection mechanics
     *  are all reused unchanged. Disabled or no plan state in context ⇒
     *  byte-identical output to the plain lexical ranking. Off by default;
     *  measure before enabling in shared configs. Merged sub-field-wise across
     *  the three levels like `absorb`/`ccr`. See src/decompress-shared.ts. */
    search?: {
        /** Enable plan-aware re-ranking + steering for search_context.
         *  Absent/false = off (byte-identical output). */
        planAware?: boolean;
    };
    /** Persistent rule reminders (kernel `Config.rules`, acp-kernel >= 0.0.70).
     *  When `enabled`, an `acp_rule` tool is injected (or advertised in the
     *  plugin manifest): passing a short `rule` records a principle-level
     *  reminder that is hard-protected from compression and stays in context
     *  for the life of the session; omitting the argument lists recorded
     *  rules for human review. `delete` removes one rule by id, `clear: true`
     *  removes all (#1399: the model has full rights over session rules and
     *  may call any of these unprompted). The feature deliberately adds NO
     *  system-prompt content (all guidance rides in the tool description).
     *  Maps to kernel `Config.rules = { enabled }`. Off unless explicitly
     *  enabled at some level. Deepest-wins like every other scalar field. */
    rules?: boolean;

    /** [#651] Drop oversized reasoning (thinking) from closed-turn `compress`
     *  tool calls at request time (src/reasoning-drop.ts, aligned with
     *  billion-context-pi #336/#339 and opencode-acp #377). Compress turns
     *  are hard-exempt from compression, so their reasoning is otherwise an
     *  unreclaimable context floor. Merged sub-field-wise across the three
     *  config levels like `absorb`. */
    reasoning?: {
        /** Master switch (default true). Set `drop: false` per-provider for
         *  models whose reasoning must round-trip unmodified. */
        drop?: boolean;
        /** A closed turn's reasoning run must exceed this many chars to be
         *  dropped (default 2048). */
        threshold?: number;
        /** (#7144 follow-up) Also drop the reasoning of ANY closed round in
         *  the protected tail, not only compress turns — those rounds leave
         *  the window (and their reasoning) at the next fold anyway. The
         *  in-flight round is never touched. Default: false. */
        tail?: boolean;
    };
    /** [#739] Opt-in guard against gpt-5.x/gpt-6.x "lattice" reasoning truncation
     *  (reasoning stops at exactly base*n+offset tokens, default 518n-2 -> 516,
     *  1034, ..., mid-thought). When engaged on a matched-model terminal round that
     *  hits the lattice AND carries an encrypted_content blob, bili buffers the
     *  response, replays its own reasoning plus a continue nudge (up to maxContinue
     *  rounds), and folds to ONE response with true summed usage. Merged sub-field-wise
     *  across the three levels like `absorb`/`reasoning`; off unless enabled at some
     *  level. See src/reasoning-guard.ts. */
    /** Legacy `outputSteering` slot retired in the Antigravity single-line
     *  streamline; retained only for silent backward compatibility with older
     *  config files (unused at runtime). */
    outputSteering?: Record<string, unknown>;
    /** [#1279] Price profile for the session cache-economics report
     *  (`acp_cache` / `/acp-cache` / `GET /__bili/cache-report`). Normalized
     *  multipliers over the input-token unit (p_in = 1): `w` = cacheWrite/input,
     *  `r` = cacheRead/input, `q` = output/input — e.g. Anthropic ≈ {w:1, r:0.1,
     *  q:4}, DeepSeek-V3 ≈ {w:1, r:0.1, q:1.5}. Drives ONLY the per-fold
     *  one-time-cost / breakeven-turns / paid-back verdicts in the report — it
     *  never affects compression triggers, cadence, or any wire behavior. Each
     *  unset field falls back to the kernel default (w=1, r=0.1, q=4); a fully
     *  unset profile yields byte-identical reports to pre-#1279 behavior. The
     *  last request's effective value is stamped onto the session and used by
     *  every report face. Merged sub-field-wise across the three levels like
     *  `absorb`. */
    priceProfile?: { w?: number; r?: number; q?: number };
    /** [#1921] Fold-state reconciliation — how the proxy reacts when the
     *  resent history no longer contains a folded message's content-hash id
     *  (client restart/resume re-serialized the history, formatting churn on
     *  tool results, duplicate-cluster shift after a deletion; see
     *  src/fold-reconcile.ts). `"repair"` (default) matches each missing
     *  covered id against an inbound candidate via its protocol-stable
     *  toolCallId or its normalized identity (NFC + whitespace-collapsed text
     *  equality at the same duplicate ordinal inside the aligned churn
     *  region) and rewrites the fold blocks' covered ids, so the fold
     *  survives byte churn. `"warn"` computes and logs the matches but never
     *  rewrites. `"off"` disables the layer entirely (pre-#1921 behavior).
     *  Env `BILI_FOLD_RECONCILE` (off|warn|repair) overrides every level.
     *  Real edits never match (normalized text differs) and honestly
     *  re-enter the wire unfolded, exactly as before. */
    reconcile?: "off" | "warn" | "repair";
    /** #7666: degenerate-terminal-turn retry budget and nudge wording. When a
     *  turn reaches its terminal with nothing usable (tag-echo emptying, bare
     *  announcement, draft tail), the pipe re-issues the same request with a
     *  TRANSIENT continuation nudge appended as a trailing user turn — the nudge
     *  never touches session state, so it is neither persisted nor replayed on
     *  the client's next request. Merged sub-field-wise across the three levels
     *  like `absorb` (per-model wording differences are the point).
     *  - `maxAttempts` (default 1, integer 0..5): how many nudge re-issues one
     *    turn may spend. 0 = OFF — a degenerate terminal passes through as an
     *    empty completed turn with no retry and no in-band error (the #5897
     *    opt-out without an env var). 1 = pre-#7666 behavior byte-for-byte.
     *    The degenerate budget is INDEPENDENT of the zero-byte-cut re-issue
     *    (#2171): each keeps its own one-shot, so a turn may now spend one of
     *    each. On exhaustion the chat lane emits the #870 in-band error naming
     *    the attempts spent; the responses lane passes the turn through.
     *  - `nudges` (optional, 1..8 non-empty strings): nudge sentence list —
     *    attempt i sends nudges[i], cycling when the list is shorter than
     *    maxAttempts. Absent = built-in list (src/degenerate-retry.ts).
     *    Cost note: the nudge is appended at the tail, so the prefix cache still
     *    hits — each extra attempt costs roughly one generation, not one
     *    full-context read. */
    degenerateRetry?: {
        /** Max nudge re-issues per turn. Integer 0..5; absent = 1. */
        maxAttempts?: number;
        /** Nudge sentence list; the i-th attempt uses the i-th sentence. */
        nudges?: string[];
    };
    /** Opt-in Factory.ai anchored iterative summarization rule (additive, does not require acknowledgePromptsRisk). */
    anchoredSummary?: boolean;
    /** Opt-in SelfCompact trigger rubric rule (additive, does not require acknowledgePromptsRisk). */
    selfCompactRubric?: boolean;
    /** Opt-in compact standing system prompt & concise proxy-accurate tool schemas (saves ~60% fixed standing token tax without mid-session cache breaks). */
    compactPrompt?: boolean;
    /** Opt-in: on a single-round in-loop compress with safe window headroom, keep the warm pre-fold prefix on Round 2 and materialize the fold once on the next client turn (eliminates Google implicit-cache double cold writes). */
    deferInLoopFoldRefresh?: boolean;
    /** Live-zone deterministic tool-output cleaning with prefix-cache-safe replay freeze. */
    ingestClean?: Partial<IngestCleanConfig>;
    /** Batch-boundary zero-LLM pruning (duplicate reads, aged failed tool inputs, recoverable old images) gated by fold piggyback or CADOC breakeven. */
    batchPrune?: Partial<BatchPruneConfig>;
    /** Lightweight zero-LLM compress-side quality audit, relative date grounding, and summary credential redaction. */
    compressAudit?: Partial<CompressAuditConfig>;
    /** Optional same-origin lighter model name for in-channel preflight summaries (auto-falls back to the main model on 400/403/404). */
    summaryModel?: string;
};
