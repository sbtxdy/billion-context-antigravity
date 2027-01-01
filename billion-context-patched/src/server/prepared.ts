import type { CoreMessage, NudgeDecision, PackSurface, Prompts } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import type { NudgeRecoveryHandle } from "../cache-ledger.js";
import type { SysPromptRollback } from "../fold-reconcile.js";
import type { PendingMediaTailLatch, PendingNudgeLatch } from "../nudge-latch.js";
import type { NudgeStamps, PendingRetrieval, Session } from "../session.js";
import type { WireProtocol } from "../util.js";

export type Prepared = {
    body: string | Buffer;
    /** The pre-serialization form of `body` when the lane built it as an
     *  object (every prepare-* does: `body` is JSON.stringify(rebuilt)).
     *  Consumers that would re-parse the string (image walk, overhead
     *  estimate) read this instead — JSON round-trips are structurally
     *  equal, and one full-body parse per consumer per turn is pure CPU
     *  (#2078 seam rationale applied to the prepared body). */
    parsedBody?: unknown;
    session: Session;
    processedMessages: CoreMessage[];
    ingressReceipt?: import("../context-feedback.js").IngressReceipt;
    /** Original CoreMessages from the protocol conversion, BEFORE processTurn
     *  folded/replaced anything. compress/decompress/acp_status need the raw
     *  text (collectBlockContent reads message text by id); processedMessages
     *  has compressed messages replaced with placeholders → empty content. */
    originalMessages: CoreMessage[];
    /** Main-agent opt-in. Relay-only flag, never serialized into the wire body. */
    prefetchContext?: boolean;
    /** #4241: set when the snapshot-render lane REPLACED the view this turn
     *  (renderMsgs !== inbound msgs, reference-checked): the outbound's ground
     *  truth is the SERVER-rendered transcript (summary anchors + store rows),
     *  so the invariant judge must reconcile the exit against THIS baseline —
     *  reconciling against the client's inbound bytes false-positives I2 on
     *  every render turn (covered/overridden originals are legitimately absent
     *  from the frozen prefix). Undefined = client-authoritative turn, the
     *  judge keeps originalMessages (byte-identical behavior). */
    judgeBaseline?: readonly CoreMessage[];
    protocol: WireProtocol;
    stream: boolean;
    compressInjected: boolean;
    /** #6963: true when this request is replaying a cached v1internal
     *  continuation leg; preserves compress-loop interception and billing while
     *  avoiding duplicate inbound capture/judge churn and stripping stale
     *  continuationToken on any loop Round-2 re-send. */
    continuationReplay?: boolean;
    /** Digests only. A continuation may belong to a different send than the latest egress. */
    v1ReplayIdentity?: import("../v1internal.js").V1ReplayIdentity;
    v1ReplaySourceSeq?: number;
    /** Read-only token probe (`:countTokens`): skip mainSend accounting and shrink arms. */
    countTokensProbe?: boolean;
    /** True when the session is driven by a cooperative agent-side plugin
     *  (x-bili-plugin header, upstream src/plugin.ts — retired in Antigravity
     *  single-line mode): tools are native, the response passes through
     *  verbatim, and usage is sniffed instead of captured by the compress loop. */
    pluginMode?: boolean;
    /** #4344: this request declared the compress tool ONLY in the MCP dialect
     *  (mcp__bili__compress, no bare `compress`) — the prepared standing
     *  prompt carries the MCP name-mapping note (withMcpDialectNote). Threads
     *  to the round-2 system rebuild for byte-parity. */
    mcpDialectNote?: boolean;
    /** #5418 watermark fastpath: extra SUCCESS-response headers built by the
     *  prepare lane (x-bili-pf-seq = this turn's server-measured element
     *  count, for client-side watermark convergence). The relay's 2xx path
     *  merges them onto the upstream response headers. */
    responseExtraHeaders?: Record<string, string>;
    responsesTextProtocol?: boolean;
    resetAfterSuccess?: boolean;
    responsesProjection?: unknown;
    anthropicSystem?: unknown;
    /** #2189: the client's billing-attribution block captured from the INBOUND
     *  anthropic system (pre-anchor). Preflight summary calls must carry it —
     *  subscription-OAuth upstreams answer calls lacking it with 429
     *  rate_limit_error "Error" (#2189). See extractBillingAttributionBlock. */
    anthropicBillingBlock?: { type: "text"; text: string };
    anthropicCacheMarks?: Map<string, { type: "ephemeral" }>;
    /** #2499: the client's own harvested message-level cache_control breakpoints
     *  (keyed by content-hash id), returned verbatim by the steady path. The
     *  round-2 rebuild applies `anthropicCacheMarks ?? anthropicClientCacheControls`
     *  exactly like the steady path — a client-managed session (no bili marks)
     *  must re-stamp its own breakpoint on the trigger turn or the post-fold
     *  prefix is never written to the prefix cache. */
    anthropicClientCacheControls?: Map<string, unknown>;
    /** Original leading system/developer prefix text captured by the kernel's
     *  openai hoist (0.0.37). The fold space no longer carries it, so every
     *  rebuilt payload and compress-loop round must re-inject it. */
    openaiSystemText?: string;
    /** The route's resolved model — read off the body on most wires, off the
     *  URL path where the body carries none (Gemini, and Anthropic-on-Vertex
     *  whose `publishers/anthropic/models/<model>:rawPredict` path is the only
     *  source). The relay's compress-loop rebuild keys its system prompt on it,
     *  so a wire without this field would rebuild against `undefined`. */
    model?: string;
    /** Immutable model and price resolved before releasing the prepare lock. */
    billing?: import("../billing.js").RequestBilling;
    /** Google wire: the client's own `systemInstruction` text (the kernel hoists
     *  it out of the fold space), the path-derived model, and the exact Round-1
     *  systemInstruction part list so Round 2+ re-requests preserve byte parity. */
    google?: { system?: string; model?: string; systemParts?: string[] };
    /** Producer-proven texts injected at the trailing Google user turn
     *  (nudge / sysNotes / deferred retrievals) so invariant-judge never
     *  false-positives when normalizeGoogleUserPartOrder places text before
     *  functionResponse. */
    sanctionedTailTexts?: string[];
    /** Producer-proven message ids deterministically rewritten during prepare
     *  (e.g. tool-result messages that received a live [ACP absorb] prompt). */
    sanctionedRewrittenIds?: string[];
    /** Producer-proven latched Google nudge texts replayed from
     *  session.metadata.latchedNudges to keep ignored-nudge prefixes byte-stable
     *  across turns until a later compression fold covers their anchor. */
    sanctionedLatchedTexts?: string[];
    /** Producer-proven SHA-256 fingerprints of latched deferred media tails
     *  replayed from session.transient.latchedMediaTails (count-budgeted). */
    sanctionedLatchedMediaFingerprints?: string[];
    /** Newly injected Google nudge for THIS turn, committed to
     *  session.metadata.latchedNudges only when upstream completes cleanly
     *  without a fold covering the turn. */
    pendingNudgeLatch?: PendingNudgeLatch;
    /** Text tails, including the version proof on a historical fact. Keep
     *  the complete shape across dispatch, continuation and settlement. */
    pendingTailLatches?: PendingNudgeLatch[];
    /** Deferred inline-media tails (e.g. acp_read_original_image) injected on
     *  THIS Google turn, committed to session.transient.latchedMediaTails on
     *  clean completion when their anchorId survives. */
    pendingMediaTailLatches?: PendingMediaTailLatch[];
    /** Ephemeral user-side tail messages (deferred retrievals + corrective
     *  drop notes) attached to Round 1 on the Google wire; preserved into
     *  in-loop Round 2+ re-requests and refreshFolded so an in-turn compress/
     *  absorb never strips the retrieved content or images from Round 2. */
    attachedTailMessages?: BiliMessage[];
    /** #1085: stable-system-anchor update notes for this turn — re-injected
     *  as trailing user messages so compress-loop rounds see the same
     *  updated-instructions context the main request did. */
    systemNotes?: string[];
    /** [#1343] Plugin-lane retrievals snapshotted onto THIS request's body.
     *  Carried so forward() commits them on upstream success or drops them
     *  (logged + corrective note) on failure — the ack is already out, so the
     *  full text must never vanish silently. */
    attachedRetrievals?: PendingRetrieval[];
    /** [#1457] ids of the corrective notes snapshotted onto THIS request's body.
     *  Committed ONLY when upstream accepts (2xx); on any failure they stay
     *  pending for the next request — a note must never be consumed before the
     *  correction actually reaches the model. */
    attachedRetrievalNoteIds?: string[];
    nudge?: NudgeDecision;
    /** #3004: post-gate delivery fact for this round's armed nudge — what
     * ACTUALLY reached the payload, not the pre-gate intent. The model-decided
     * gate runs asynchronously between diagNudge's label and the rebuild, so
     * consumers that need truth (self-heal streaks, log labels) read this.
      * "injected": an advisory/directive/fallback message landed; "vetoed":
      * the decision gate ran and nothing was injected (model declined or the
      * answer was unusable); "skipped": armed but nothing renderable (empty
      * nudge text / yes-with-no-live-range); "gated" (#3461): over-limit
      * pressure admitted by standing gates but withheld this round by the
      * proxy's own cooldown / latch-cap backoff (not delivered to the model,
      * so self-heal `nudgeActive` counts `"injected"` only). Undefined = no
      * arm this round, or the arm was gated off before delivery was attempted
      * (suppression / breaker / gate off). */
     nudgeOutcome?: "injected" | "vetoed" | "skipped" | "gated";
     /** True when this turn delivered the one-shot pre-snip compress yield nudge
      *  (`gate=awaiting-compress` or cooldown bypass for pre-snip yield). */
     snipYieldGranted?: boolean;
     /** The nudge stamps before this turn, so a rejected request can un-show its nudge (rejectNudge). */
     nudgeStampsBefore?: NudgeStamps;
     /** Handle for this turn's booked cache-ledger recovery nudge event so
      *  unsettled disconnects/failures can roll it back without harming earlier turns. */
     nudgeRecoveryHandle?: NudgeRecoveryHandle;
     /** Pre-turn system-prompt fingerprint & deferral snapshot so an aborted/failed
      *  changed-prompt turn rolls back cleanly and its replay still defers once. */
     sysPromptRollback?: SysPromptRollback;
     /** Pre-turn pressureNudgeGate snapshot so an aborted/failed pressure turn
      *  rolls back cleanly without suppressing the immediate retry. */
     pressureNudgeGateRollback?: { existed: boolean; value: unknown };
     /** Whether this turn consumed the one-shot breakerRescue token so an
      *  unsettled abort/pre-dispatch failure restores it. */
     breakerRescueRollback?: boolean;
    /** Render strategy the prepare used for processTurn ("none" for codex
     *  compaction triggers / ACP_RENDER_NONE). The #422 fold-refresh hook in
     *  forward() re-runs processTurn with the same strategy so the re-request
     *  renders tags exactly like the request that produced it. */
    renderTags?: "text-only" | "none";
    /** [#1592] Optional reasoning-drop closure applied on a wire's steady path
     *  (Google v1internal serializes thinking itself and leaves this unset).
     *  When present, refreshFolded must apply the SAME drop the steady path used, or the folded re-request and
     *  the next client turn render one history with two shapes (mid-history
     *  byte-prefix break on every fold). */
    dropReasoning?: (msgs: BiliMessage[]) => BiliMessage[];
     /** Effective compression prompts for this request (three-level cascade,
      *  defaults to the kernel's defaultPrompts). Carried so the compress loop
      *  in forward() rebuilds the SAME system prompt the request was prepared
      *  with. */
    prompts?: Prompts;
    /** Effective pack surface (promptPack) for this request: tool prompts,
      *  system-prompt sections, nudge sections. Same carrying rationale as
      *  prompts — the compress loop must rebuild the identical surface. */
    surface?: PackSurface;
    /** #388: side request (title-gen etc.) — transport with render-tag strip
     *  only. Skips preflight (handle() returns before it), the fake-completion
     *  retry wrapper, the compress loop, and every usage-sniffing pipe; the
     *  #460 strip pipes in forward() run with session=undefined. */
    sidePassthrough?: boolean;
    sideV1Wrapped?: boolean;
    /** Elapsed time (ms) spent in egress image rescaling during prepareGoogle. */
    imageRescaleMs?: number;
};
