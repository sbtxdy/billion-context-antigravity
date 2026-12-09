import { rawForRef, refForRaw, BLOCKED_REF } from "./refs.js";
import { ACP_TOOL_NAMES, ABSORB_TOOL_NAME, BLOCK_OP_TOOL_NAMES } from "./compress-tools.js";
import { isStoredPlaceholderText, parseStoredPlaceholder } from "./ccr.js";
import {
  collectFailedCompressCallIds,
  collectLatestProtected,
  collectProtectedToolCallIds,
  hasMediaPayload,
  isMessageLatestProtected,
  isMessageProtectedWithPairing,
  matchToolPattern,
  type LatestProtected,
} from "./protected.js";
import type {
  AbsorbConfig,
  AbsorbRecord,
  AbsorbViewMode,
  Config,
  CompressionState,
  CoreMessage,
} from "./types.js";

/**
 * Instant tool-result absorption ("absorb") — the middle layer between
 * "let output pile up until a 50K-token nudge fires" and "the model can't
 * work at a 10K window". When enabled, the kernel appends a FORCED prompt to
 * every eligible large tool result demanding the model immediately distill it
 * via absorb({ ref, summary }); the original tool-call + tool-result pair is
 * then hidden from all subsequent turns, leaving the model's absorb call as
 * the durable record. Absorb calls are ordinary messages: the regular
 * compression pipeline can fold them later (orthogonal by design).
 */

export const ABSORB_PROMPT_MARKER = "[ACP absorb]";
export const ABSORBED_SUMMARY_PREFIX = "[ACP absorbed";

const ABSORB_PROMPT_TAIL_ANCHOR = `\n\n${ABSORB_PROMPT_MARKER} This tool result (`;
const MIN_MEDIA_TOKENS = 1024;
const MAX_INLINE_IMAGE_TOKENS = 2805;

type MediaSidecarMessage = CoreMessage & {
  imageBase64?: unknown;
  imageMediaType?: unknown;
  imagePart?: unknown;
  rawOpenaiContent?: unknown;
  rawOpenaiContentParts?: unknown;
  rawAnthropicBlock?: unknown;
  rawResponsesItem?: unknown;
  rawGoogleParts?: unknown[];
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isGoogleMediaPart(part: Record<string, unknown>): boolean {
  return (
    part.inlineData != null ||
    part.inline_data != null ||
    part.fileData != null ||
    part.file_data != null ||
    part.videoMetadata != null
  );
}

function inlineBase64LenImageTokens(b64Len: number): number {
  const decodedBytes = Math.floor((b64Len * 3) / 4);
  return Math.min(
    MAX_INLINE_IMAGE_TOKENS,
    Math.max(MIN_MEDIA_TOKENS, Math.ceil(decodedBytes / 128)),
  );
}

function dataUrlBase64Length(url: string): number | null {
  if (!url.startsWith("data:")) return null;
  const idx = url.indexOf(";base64,");
  if (idx < 0) return null;
  return url.length - (idx + 8);
}

function stripAppendedAbsorbPrompt(text: string): string {
  const idx = text.lastIndexOf(ABSORB_PROMPT_TAIL_ANCHOR);
  return idx === -1 ? text : text.slice(0, idx);
}

/** Deterministic, bounded vision-token estimate for media sidecars carried on a
 *  CoreMessage (matches real vision-tile order of magnitude: [1024, 2805]/image
 *  so media-bearing tool results neither undercount as ~131 text-only tokens
 *  nor over-credit by 15x raw base64/4). */
export function estimateMessageMediaTokens(msg: CoreMessage): number {
  const m = msg as MediaSidecarMessage;
  let total = 0;

  if (Array.isArray(m.rawGoogleParts)) {
    const scoreGooglePart = (part: Record<string, unknown>): void => {
      const inline = isPlainRecord(part.inlineData)
        ? part.inlineData
        : isPlainRecord(part.inline_data)
          ? part.inline_data
          : undefined;
      if (inline) {
        total +=
          typeof inline.data === "string" && inline.data.length > 0
            ? inlineBase64LenImageTokens(inline.data.length)
            : MIN_MEDIA_TOKENS;
        return;
      }
      if (
        part.fileData != null ||
        part.file_data != null ||
        part.videoMetadata != null
      ) {
        total += MIN_MEDIA_TOKENS;
      }
    };
    for (const raw of m.rawGoogleParts) {
      if (!isPlainRecord(raw)) continue;
      scoreGooglePart(raw);
      if (
        isPlainRecord(raw.functionResponse) &&
        Array.isArray(raw.functionResponse.parts)
      ) {
        for (const sub of raw.functionResponse.parts) {
          if (isPlainRecord(sub)) scoreGooglePart(sub);
        }
      }
    }
    if (total > 0) return total;
  }

  if (typeof m.imageBase64 === "string" && m.imageBase64.length > 0) {
    return inlineBase64LenImageTokens(m.imageBase64.length);
  }

  if (isPlainRecord(m.rawAnthropicBlock)) {
    const ab = m.rawAnthropicBlock;
    const scoreAnthropic = (blk: Record<string, unknown>): void => {
      if (blk.type === "text") return;
      const src = isPlainRecord(blk.source) ? blk.source : undefined;
      if (src && typeof src.data === "string" && src.data.length > 0) {
        total += inlineBase64LenImageTokens(src.data.length);
      } else {
        total += MIN_MEDIA_TOKENS;
      }
    };
    if (ab.type === "tool_result" && Array.isArray(ab.content)) {
      for (const blk of ab.content) {
        if (isPlainRecord(blk)) scoreAnthropic(blk);
      }
      if (total > 0) return total;
    } else if (ab.type !== "tool_result" && ab.type !== "redacted_thinking") {
      scoreAnthropic(ab);
      if (total > 0) return total;
    }
  }

  if (Array.isArray(m.rawOpenaiContentParts)) {
    for (const part of m.rawOpenaiContentParts) {
      if (!isPlainRecord(part)) continue;
      if (
        part.type === "image_url" &&
        isPlainRecord(part.image_url) &&
        typeof part.image_url.url === "string"
      ) {
        const b64Len = dataUrlBase64Length(part.image_url.url);
        total +=
          b64Len !== null
            ? inlineBase64LenImageTokens(b64Len)
            : MIN_MEDIA_TOKENS;
      }
    }
    if (total > 0) return total;
  }

  if (isPlainRecord(m.rawResponsesItem)) {
    const item = m.rawResponsesItem;
    const scoreResp = (p: Record<string, unknown>): void => {
      if (p.type !== "input_image") return;
      if (typeof p.image_url === "string") {
        const b64Len = dataUrlBase64Length(p.image_url);
        total +=
          b64Len !== null
            ? inlineBase64LenImageTokens(b64Len)
            : MIN_MEDIA_TOKENS;
      } else {
        total += MIN_MEDIA_TOKENS;
      }
    };
    scoreResp(item);
    if (Array.isArray(item.content)) {
      for (const p of item.content) {
        if (isPlainRecord(p)) scoreResp(p);
      }
    }
    if (Array.isArray(item.output)) {
      for (const p of item.output) {
        if (isPlainRecord(p)) scoreResp(p);
      }
    }
    if (total > 0) return total;
  }

  return hasMediaPayload(msg) ? MIN_MEDIA_TOKENS : 0;
}

/** Estimate total tokens of an absorb target (original text without any
 *  injected [ACP absorb] tail prompt + bounded media payload estimate). */
export function estimateAbsorbTargetTokens(
  msg: CoreMessage,
  countTokens: (text: string) => number,
): number {
  const cleanText = stripAppendedAbsorbPrompt(msg.text ?? "");
  return countTokens(cleanText) + estimateMessageMediaTokens(msg);
}

/** Canonical deterministic replacement text for proxy-mode ("inline-summary")
 *  absorbed tool results. */
export function formatAbsorbedSummary(summary: string, ref?: string): string {
  const tag = ref
    ? `${ABSORBED_SUMMARY_PREFIX} ${ref}]`
    : `${ABSORBED_SUMMARY_PREFIX}]`;
  return `${tag} Original tool output hidden; distilled summary retained:\n${summary}`;
}

function replaceAbsorbedToolResult(
  msg: CoreMessage,
  record: AbsorbRecord,
  state: CompressionState,
): CoreMessage {
  const ref = refForRaw(state.messageRefs, record.resultMessageId) ?? undefined;
  const baseText = formatAbsorbedSummary(record.summary, ref);
  const m = msg as MediaSidecarMessage;
  const rawText = m.text ?? "";
  const stored = parseStoredPlaceholder(rawText);
  const absorbedText = stored
    ? `${baseText}\n   → ${stored.retrieveToolName}("${stored.ref}") returns the full stored text`
    : baseText;

  const alreadyReplaced =
    rawText === absorbedText ||
    (rawText.startsWith(`${baseText}\n   → `) &&
      rawText.endsWith(" returns the full stored text"));
  if (alreadyReplaced && !hasMediaPayload(m)) {
    return msg;
  }

  const next: MediaSidecarMessage = { ...m, text: absorbedText };
  delete next.imageBase64;
  delete next.imageMediaType;
  delete next.imagePart;
  delete next.rawOpenaiContent;
  delete next.rawOpenaiContentParts;

  if (Array.isArray(m.rawGoogleParts)) {
    const rewritten: unknown[] = [];
    let hasFr = false;
    for (const raw of m.rawGoogleParts) {
      if (!isPlainRecord(raw)) continue;
      if (isPlainRecord(raw.functionResponse)) {
        hasFr = true;
        const fr = raw.functionResponse;
        const nextFr: Record<string, unknown> = {
          ...fr,
          response: { output: absorbedText },
        };
        delete nextFr.parts;
        rewritten.push({ ...raw, functionResponse: nextFr });
        continue;
      }
      if (isGoogleMediaPart(raw)) continue;
      rewritten.push(raw);
    }
    if (hasFr) {
      next.rawGoogleParts = rewritten;
    } else {
      delete next.rawGoogleParts;
    }
  }

  if (isPlainRecord(m.rawAnthropicBlock)) {
    if (m.rawAnthropicBlock.type === "tool_result") {
      next.rawAnthropicBlock = { ...m.rawAnthropicBlock, content: absorbedText };
    } else {
      delete next.rawAnthropicBlock;
    }
  }

  if (isPlainRecord(m.rawResponsesItem)) {
    if (
      m.rawResponsesItem.type === "function_call_output" ||
      m.rawResponsesItem.type === "custom_tool_call_output"
    ) {
      next.rawResponsesItem = { ...m.rawResponsesItem, output: absorbedText };
    } else {
      delete next.rawResponsesItem;
    }
  }

  return next;
}

export const DEFAULT_ABSORB_CONFIG: AbsorbConfig = {
  enabled: false,
  toolName: ABSORB_TOOL_NAME,
  // Raised 1000 → 4000 (issue #352): lossless CCR takes over large-result
  // handling; absorb's forced distillation only fires above the new bar.
  minToolTokens: 4000,
  contextThresholdPct: 0,
  excludeTools: [],
};

export function resolveAbsorbConfig(config: Config): AbsorbConfig {
  return { ...DEFAULT_ABSORB_CONFIG, ...(config.absorb ?? {}) };
}

function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  if (tokens < 10000) return (tokens / 1000).toFixed(1) + "K";
  return Math.round(tokens / 1000) + "K";
}

export function buildAbsorbPrompt(
  ref: string,
  tokens: number,
  toolName: string = ABSORB_TOOL_NAME,
): string {
  return (
    `${ABSORB_PROMPT_MARKER} This tool result (~${formatTokenCount(tokens)} tokens) will be REMOVED from context. ` +
    `Your IMMEDIATE next action: call ${toolName}({ ref: "${ref}", summary: "..." }) — summary = distilled essentials only ` +
    `(outcome, key values, exact paths:lines, error text verbatim, decisions). ` +
    `Afterwards work from your summary; do NOT re-run this tool. ` +
    `If the result contains nothing you need, call ${toolName} with summary "(nothing needed)".`
  );
}

/** System-prompt section for adapters with absorb enabled. */
export function buildAbsorbSystemPrompt(
  toolName: string = ABSORB_TOOL_NAME,
): string {
  return `INSTANT TOOL-RESULT ABSORPTION (${toolName})

Some tool results end with a ${ABSORB_PROMPT_MARKER} instruction. When you see one, your IMMEDIATE next action must be calling ${toolName}({ ref, summary }) — distill that tool result's essentials into summary: outcome, key values, exact paths:lines, error text verbatim, decisions. The original output is then removed from context; your ${toolName} summary becomes the only durable record of it, so distill carefully. Never call another tool or answer the user before absorbing a marked result. Do not re-run the original tool afterwards — work from your summary. ${toolName} calls are ordinary context: the regular compression system may fold them later like any other message.`;
}

function isAcpOrConfiguredTool(
  toolName: string | undefined,
  cfg: AbsorbConfig,
): boolean {
  if (!toolName) return false;
  if (toolName === cfg.toolName) return true;
  // #5765: opt-in block ops are out of ACP_TOOL_NAMES but still bili-owned —
  // their receipts must not become absorb candidates when the feature is on.
  return ACP_TOOL_NAMES.has(toolName) || BLOCK_OP_TOOL_NAMES.has(toolName);
}

const NO_PROTECTED_CALLS = new Set<string>();

/** True when a tool-result message is in scope for absorption prompting:
 *  a tool-result of a non-ACP, non-excluded, non-protected tool. */
export function isAbsorbCandidate(
  msg: CoreMessage,
  config: Config,
  latest?: LatestProtected,
  protectedCallIds?: Set<string>,
  failedCompressCallIds?: Set<string>,
): boolean {
  if (msg.contentType !== "tool-result" || !msg.toolCallId) return false;
  if (isStoredPlaceholderText(msg.text ?? "") && !hasMediaPayload(msg)) return false;
  const cfg = resolveAbsorbConfig(config);
  if (isAcpOrConfiguredTool(msg.toolName, cfg)) return false;
  if (
    isMessageProtectedWithPairing(
      msg,
      config,
      protectedCallIds ?? NO_PROTECTED_CALLS,
      failedCompressCallIds,
    )
  )
    return false;
  if (latest && isMessageLatestProtected(msg, latest)) return false;
  for (const pattern of cfg.excludeTools) {
    if (msg.toolName && matchToolPattern(msg.toolName, pattern)) return false;
  }
  if (cfg.mediaOnly && !hasMediaPayload(msg)) return false;
  return true;
}

/** Apply recorded absorptions to the visible message view:
 *  - "drop-pair" (default, plugin mode): drop both halves of each recorded pair
 *    assuming the client persists the model's absorb call in history.
 *  - "inline-summary" (proxy mode): keep the original tool-call untouched
 *    (preserving tool pairing and Gemini thoughtSignature) and replace the
 *    tool-result in place with the retained distilled summary, stripping heavy
 *    media and raw sidecars deterministically. */
export function hideAbsorbedMessages(
  messages: CoreMessage[],
  state: CompressionState,
  viewMode: AbsorbViewMode = "drop-pair",
): CoreMessage[] {
  const records = state.absorbed ?? [];
  if (records.length === 0) return messages;
  if (viewMode === "inline-summary") {
    const byResultId = new Map<string, AbsorbRecord>();
    for (const record of records) {
      if (record.resultMessageId) byResultId.set(record.resultMessageId, record);
    }
    if (byResultId.size === 0) return messages;
    let changed = false;
    const out = messages.map((msg) => {
      const rec = byResultId.get(msg.id);
      if (!rec) return msg;
      const replaced = replaceAbsorbedToolResult(msg, rec, state);
      if (replaced !== msg) changed = true;
      return replaced;
    });
    return changed ? out : messages;
  }
  const hidden = new Set<string>();
  for (const record of records) {
    if (record.callMessageId) hidden.add(record.callMessageId);
    if (record.resultMessageId) hidden.add(record.resultMessageId);
  }
  return messages.filter((msg) => !hidden.has(msg.id));
}

export interface AppendAbsorbPromptsResult {
  messages: CoreMessage[];
  promptedCount: number;
}

/** Append the forced absorb prompt to every eligible, un-absorbed, large
 *  tool result in the visible view. Per-turn view-only text (never persisted
 *  by the kernel): the prompt re-appears each turn until the model absorbs,
 *  and disappears once the pair is hidden by hideAbsorbedMessages. */
export function appendAbsorbPrompts(
  messages: CoreMessage[],
  state: CompressionState,
  config: Config,
  tokenCount: number,
  countTokens: (text: string) => number,
): AppendAbsorbPromptsResult {
  const cfg = resolveAbsorbConfig(config);
  if (!cfg.enabled) return { messages, promptedCount: 0 };

  const limit = config.modelContextLimit;
  if (
    cfg.contextThresholdPct > 0 &&
    limit > 0 &&
    tokenCount < cfg.contextThresholdPct * limit
  ) {
    return { messages, promptedCount: 0 };
  }

  const absorbedIds = new Set<string>();
  for (const record of state.absorbed ?? []) {
    if (record.resultMessageId) absorbedIds.add(record.resultMessageId);
  }

  let promptedCount = 0;
  const latest = collectLatestProtected(messages, config);
  const protectedCallIds = collectProtectedToolCallIds(messages, config);
  const failedCompressCallIds = collectFailedCompressCallIds(messages, config);
  const out = messages.map((msg) => {
    if (
      !isAbsorbCandidate(
        msg,
        config,
        latest,
        protectedCallIds,
        failedCompressCallIds,
      )
    )
      return msg;
    if (absorbedIds.has(msg.id)) return msg;
    const text = msg.text ?? "";
    if (text.includes(ABSORB_PROMPT_MARKER)) return msg;
    const textTokens = countTokens(text);
    // #3402 / AC-R3-K2: image bytes are not in msg.text, so countTokens(text)
    // never reaches minToolTokens for a media result — exempt media payloads
    // regardless of mediaOnly (when mediaOnly is true, non-media results are
    // already screened out by isAbsorbCandidate).
    const mediaExempt = hasMediaPayload(msg);
    if (!mediaExempt && textTokens < cfg.minToolTokens) return msg;
    const tokens = textTokens + estimateMessageMediaTokens(msg);
    const ref = refForRaw(state.messageRefs, msg.id);
    if (!ref || ref === BLOCKED_REF) return msg;
    promptedCount++;
    return {
      ...msg,
      text: text + "\n\n" + buildAbsorbPrompt(ref, tokens, cfg.toolName),
    };
  });
  return { messages: out, promptedCount };
}

export interface ParsedAbsorb {
  ref: string;
  summary: string;
  absorbCallId?: string;
}

/** Lenient parse of an absorb tool-call argument object. Accepts `ref`
 *  spellings ref/messageId/of and summary spellings summary/content, plus a
 *  JSON-encoded string payload (stringifying providers). */
export function parseAbsorbInput(
  input: unknown,
  callId?: string,
  onWarn?: (message: string) => void,
): ParsedAbsorb | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof input === "string") {
    try {
      const parsed: unknown = JSON.parse(input);
      if (parsed && typeof parsed === "object") {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = null;
    }
  } else if (input && typeof input === "object") {
    obj = input as Record<string, unknown>;
  }
  if (!obj) {
    onWarn?.(`[acp-absorb-input] rejected: not an object (${typeof input})`);
    return null;
  }
  const ref = pickString(obj, "ref", "messageId", "of");
  const summary = pickString(obj, "summary", "content");
  if (typeof ref !== "string" || typeof summary !== "string") {
    onWarn?.(
      `[acp-absorb-input] rejected: need ref (string) + summary (string); keys: ${Object.keys(obj).join(",")}`,
    );
    return null;
  }
  return {
    ref: ref.trim(),
    summary,
    ...(callId ? { absorbCallId: callId } : {}),
  };
}

function pickString(
  obj: Record<string, unknown>,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export interface AbsorbInput {
  ref: string;
  summary: string;
  absorbCallId?: string;
  messages: CoreMessage[];
  state: CompressionState;
  config: Config;
  countTokens?: (text: string) => number;
  viewMode?: AbsorbViewMode;
}

export interface AbsorbOutcome {
  state: CompressionState;
  ok: boolean;
  resultText: string;
}

/** Apply a model-issued absorb call: validate the target tool-result, record
 *  the absorption in state, and report. The pair is hidden on the NEXT
 *  processTurn (hideAbsorbedMessages), never mid-turn. */
export function applyAbsorb(input: AbsorbInput): AbsorbOutcome {
  const countTokens =
    input.countTokens ?? ((text: string) => Math.ceil(text.length / 4));
  const summary = input.summary?.trim() ?? "";
  if (!summary) {
    return {
      state: input.state,
      ok: false,
      resultText:
        "absorb failed: summary is empty — provide the distilled key info of the tool result.",
    };
  }

  const cfg = resolveAbsorbConfig(input.config);
  const rawId = rawForRef(input.state.messageRefs, input.ref.trim());
  if (!rawId) {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ref ${input.ref} does not exist in this session (it may be hidden, already compressed, or stale).`,
    };
  }
  const existing = (input.state.absorbed ?? []).find(
    (record) => record.resultMessageId === rawId,
  );
  if (existing) {
    return {
      state: input.state,
      ok: true,
      resultText: `already absorbed (${input.ref}) — no change.`,
    };
  }
  const target = input.messages.find((m) => m.id === rawId);
  if (!target) {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ref ${input.ref} is not visible in this session (hidden or compressed).`,
    };
  }
  if (target.contentType !== "tool-result") {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ref ${input.ref} is a ${target.contentType}, not a tool result.`,
    };
  }
  // #3371 discipline: screening and execution must share one judgment — a
  // mediaOnly session never absorbs a target that isAbsorbCandidate would skip.
  if (cfg.mediaOnly && !hasMediaPayload(target)) {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ${input.ref} carries no media payload — absorb is scoped to image-bearing results (compress.absorb.mediaOnly).`,
    };
  }
  if (isAcpOrConfiguredTool(target.toolName, cfg)) {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ${target.toolName} is an ACP-managed tool result — it is not absorbable.`,
    };
  }
  if (
    isMessageProtectedWithPairing(
      target,
      input.config,
      collectProtectedToolCallIds(input.messages, input.config),
      collectFailedCompressCallIds(input.messages, input.config),
    ) ||
    isMessageLatestProtected(
      target,
      collectLatestProtected(input.messages, input.config),
    )
  ) {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ${target.toolName} is a protected tool — its results must stay visible.`,
    };
  }
  if (!target.toolCallId) {
    return {
      state: input.state,
      ok: false,
      resultText: `absorb failed: ref ${input.ref} has no tool-call id — cannot pair it for hiding.`,
    };
  }

  const call = input.messages.find(
    (m) => m.contentType === "tool-call" && m.toolCallId === target.toolCallId,
  );
  const tokens = estimateAbsorbTargetTokens(target, countTokens);
  const summaryTokens = countTokens(summary);
  const viewMode = input.viewMode ?? cfg.viewMode ?? "drop-pair";
  const tokensReclaimed =
    viewMode === "inline-summary" ? Math.max(0, tokens - summaryTokens) : tokens;

  const record: AbsorbRecord = {
    toolCallId: target.toolCallId,
    callMessageId: call?.id ?? "",
    resultMessageId: target.id,
    ...(input.absorbCallId ? { absorbCallId: input.absorbCallId } : {}),
    summary,
    tokensReclaimed,
    createdAt: Date.now(),
  };
  const filteredTruncateLatch = input.state.emergencyTruncateLatch?.filter(
    (entry) => entry.ref !== input.ref,
  );
  const state: CompressionState = {
    ...input.state,
    absorbed: [...(input.state.absorbed ?? []), record],
    stats: {
      ...input.state.stats,
      absorbedTokens: (input.state.stats.absorbedTokens ?? 0) + tokensReclaimed,
    },
    ...(input.state.emergencyTruncateLatch !== undefined
      ? {
          emergencyTruncateLatch:
            filteredTruncateLatch && filteredTruncateLatch.length > 0
              ? filteredTruncateLatch
              : undefined,
        }
      : {}),
    // #3939 ⑤: the absorb call is a deliberate history-rewriting action (a
    // fold-class boundary, same family as applyCompression) — release the
    // view latch here so the hide lands THIS turn, not at some later fold.
    // Keeps absorb's instant-reclaim contract; quiet turns stay latched.
    viewLatches: undefined,
  };

  const bloat =
    summaryTokens >= tokens && tokens > 0
      ? ` WARNING: your summary (~${formatTokenCount(summaryTokens)} tokens) is not smaller than the original (~${formatTokenCount(tokens)} tokens) — distill harder next time.`
      : "";
  return {
    state,
    ok: true,
    resultText: `absorbed ${input.ref} (~${formatTokenCount(tokens)} tokens → summary ~${formatTokenCount(summaryTokens)}). The original tool output is now hidden; your summary is the durable record.${bloat}`,
  };
}
