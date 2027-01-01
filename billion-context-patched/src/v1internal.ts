// #3129: CloudCode / Antigravity `v1internal` wire dialect adapter (host-side).
//
// Antigravity's language_server + agy CLI do NOT talk plain Gemini. They POST to
// `/v1internal:{streamGenerateContent|generateContent|countTokens}` with a
// CloudCode OUTER ENVELOPE around the standard GenerateContentRequest, and they
// receive the response wrapped back in an envelope. Pure string/object shuffling
// here — no kernel involvement, no state. The kernel only ever sees the
// UNWRAPPED standard shape; this module is the dialect boundary.
//
//   request  { project, requestId, model, userAgent, requestType,
//              request: { contents, systemInstruction, tools, generationConfig,
//                        sessionId } }
//   response { response: <GenerateContentResponse>, traceId, metadata }
//
// The inner request.sessionId is constant across ALL windows/sessions (signed
// int64 of the FNV-1a empty-string hash, "-3750763034362895579") — it must NOT
// be used as conversation identity; extractConversationId does that instead.

import { createHash } from "node:crypto";
import { defaultCountTokens } from "acp-kernel";
import { signLeadingFunctionCall, type GooglePart } from "acp-kernel/wire";
import {
    base64ImageCost,
    estimateBase64TextTokens,
    isTextInlineMime,
    REMOTE_IMAGE_TOKENS,
    resolveImageBilling,
    type ImageBillingMode,
    type ResolvedImageBilling,
} from "./image-tokens.js";
import { createSseFramer, finalizeSseLineEndings } from "./sse-util.js";
import { imageTokenCapEnv } from "./knobs.js";

const V1_MODEL_ENDPOINTS = ["streamGenerateContent", "generateContent", "countTokens"] as const;

// The proxy sees these as `/bili/<origin>/v1internal:<ep>` (or bare
// `/v1internal:<ep>` in tests), so match the endpoint by suffix rather than by
// exact whole-path equality.
function isV1InternalPath(urlPath: string): boolean {
    const p = urlPath.split("?", 2)[0];
    return V1_MODEL_ENDPOINTS.some((e) => p.endsWith("/v1internal:" + e));
}

// The `/v1internal:*` path is Antigravity-exclusive (a standard Gemini call
// never lands there), so within it any object `request` field unambiguously
// marks a CloudCode envelope — no need to inspect the inner shape (which keeps
// countTokens variants whose inner may lack `contents` covered).
export function isV1InternalRequest(urlPath: string, parsed: unknown): boolean {
    if (!isV1InternalPath(urlPath)) return false;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const req = (parsed as Record<string, unknown>).request;
    return !!req && typeof req === "object" && !Array.isArray(req);
}

export function unwrapV1Internal(
    parsed: Record<string, unknown>,
): { inner: Record<string, unknown>; meta: Record<string, unknown>; model?: string } {
    const meta: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(parsed)) {
        if (k === "request") continue;
        meta[k] = v;
    }
    const innerReq = parsed.request;
    const inner: Record<string, unknown> = innerReq && typeof innerReq === "object" && !Array.isArray(innerReq)
        ? { ...(innerReq as Record<string, unknown>) }
        : { contents: [] };
    const model = typeof meta.model === "string" ? meta.model : undefined;
    return { inner, meta, model };
}

export function wrapV1Internal(inner: Record<string, unknown>, meta: Record<string, unknown>): Record<string, unknown> {
    return { ...meta, request: inner };
}

const CONVERSATION_ID_RE = /Conversation ID:\s*([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

function systemInstructionText(inner: Record<string, unknown>): string {
    const si = inner.systemInstruction;
    if (typeof si === "string") return si;
    if (si && typeof si === "object" && !Array.isArray(si)) {
        const parts = (si as { parts?: unknown }).parts;
        if (Array.isArray(parts)) {
            return parts.map((p) => {
                if (typeof p === "string") return p;
                if (p && typeof p === "object") {
                    const t = (p as { text?: unknown }).text;
                    return typeof t === "string" ? t : "";
                }
                return "";
            }).join("\n");
        }
    }
    return "";
}

const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;

// Stable per-conversation UUID from the `<user_information>` block; null when
// absent (pure-CLI sessions) so the caller falls back to content-prefix affinity.
export function extractConversationId(inner: Record<string, unknown>): string | null {
    const m = CONVERSATION_ID_RE.exec(systemInstructionText(inner));
    return m ? m[1] : null;
}

/** Extract conversation UUID for `requestType=checkpoint` side requests: prefers
 *  the `<user_information>` Conversation ID, falling back to a UUID inside
 *  `meta.requestId` (e.g. `checkpoint/<UUID>`). */
export function extractV1CheckpointConvId(
    meta: Record<string, unknown>,
    inner: Record<string, unknown>,
): string | undefined {
    const fromInner = extractConversationId(inner);
    if (fromInner) return fromInner;
    if (typeof meta.requestId === "string") {
        const m = UUID_RE.exec(meta.requestId);
        if (m) return m[0];
    }
    return undefined;
}

// Background utility call → verbatim passthrough, never enters the ACP state
// machine (#3129): explicit non-agent requestType (except custom_agent carrying
// Conversation ID or tools), OR (no Conversation ID AND no tools AND a
// flash-lite micro-model).
export function isV1BackgroundSideRequest(meta: Record<string, unknown>, inner: Record<string, unknown>): boolean {
    const requestType = typeof meta.requestType === "string" ? meta.requestType : undefined;
    const hasConvId = extractConversationId(inner) !== null;
    const tools = inner.tools;
    const hasTools = Array.isArray(tools) && tools.length > 0;
    if (requestType === "custom_agent") return !hasConvId && !hasTools;
    if (requestType !== undefined && requestType !== "agent") return true;
    if (hasConvId) return false;
    if (hasTools) return false;
    const model = typeof meta.model === "string" ? meta.model : "";
    return model.includes("flash-lite");
}

// #6963: a MAX_TOKENS-cut turn is continued by resending the SAME input plus a
// `continuationToken` — upstream binds the token to the exact bytes it saw on
// the minting leg and 400s any deviation ("pass the exact same input and
// conversation history as the initial request"). The token may ride the
// envelope meta, the inner request root, or inner.generationConfig, in
// camelCase or snake_case.
type V1Continuation = { location: "meta" | "inner" | "generationConfig"; key: string; value: string };

const CONTINUATION_TOKEN_KEYS = ["continuationToken", "continuation_token"] as const;
const OUTPUT_BUDGET_KEYS = ["maxOutputTokens", "max_output_tokens"] as const;

export interface V1ReplayIdentity { scope: string; input: string }

export function v1ReplayDigest(value: string): string {
    return createHash("sha256").update(value).digest("base64url");
}

// Request IDs change between legs. Hash the *client's* input before prepare
// rewrites it, ignoring just the token and the growing output allowance.
export function v1ReplayIdentity(origin: string, meta: Record<string, unknown>, inner: Record<string, unknown>): V1ReplayIdentity {
    const clean = { ...inner };
    for (const key of CONTINUATION_TOKEN_KEYS) delete clean[key];
    const gc = clean.generationConfig;
    if (gc && typeof gc === "object" && !Array.isArray(gc)) {
        const rest = { ...(gc as Record<string, unknown>) };
        for (const key of [...CONTINUATION_TOKEN_KEYS, ...OUTPUT_BUDGET_KEYS]) delete rest[key];
        if (Object.keys(rest).length) clean.generationConfig = rest;
        else delete clean.generationConfig;
    }
    return { scope: v1ReplayDigest(JSON.stringify([origin, meta.project, meta.model])), input: v1ReplayDigest(JSON.stringify(clean)) };
}

/** Inspect the already parsed frame on both the unwrap and verbatim paths. */
export function v1ResponseTokenDigest(frame: Record<string, unknown>): string | undefined {
    const inner = frame.response && typeof frame.response === "object" ? frame.response as Record<string, unknown> : frame;
    const candidate = Array.isArray(inner.candidates) ? inner.candidates[0] : undefined;
    const token = readContinuationToken(inner) ?? readContinuationToken(frame)
        ?? (candidate && typeof candidate === "object" ? readContinuationToken(candidate) : undefined);
    return token ? v1ReplayDigest(token.value) : undefined;
}

function readContinuationToken(obj: Record<string, unknown>): { key: string; value: string } | undefined {
    for (const key of CONTINUATION_TOKEN_KEYS) {
        const v = obj[key];
        if (typeof v === "string" && v.length > 0) return { key, value: v };
    }
    return undefined;
}

export function findV1Continuation(meta: Record<string, unknown>, inner: Record<string, unknown>): V1Continuation | undefined {
    const atMeta = readContinuationToken(meta);
    if (atMeta !== undefined) return { location: "meta", ...atMeta };
    const atInner = readContinuationToken(inner);
    if (atInner !== undefined) return { location: "inner", ...atInner };
    const gc = inner.generationConfig;
    if (gc && typeof gc === "object" && !Array.isArray(gc)) {
        const atGc = readContinuationToken(gc as Record<string, unknown>);
        if (atGc !== undefined) return { location: "generationConfig", ...atGc };
    }
    return undefined;
}

// Rebuild the continuation leg's inner from the cached minting-leg egress inner:
// contents / systemInstruction / tools / sessionId / the rest of
// generationConfig stay byte-identical to what upstream minted the token for;
// only the client's fresh maxOutputTokens (accumulated across legs — upstream
// tells the client to pass a HIGHER value) and the token itself are spliced
// back. A token located in the envelope meta is not spliced here: the relay
// re-wraps with the incoming leg's own meta, which already carries it.
export function spliceV1ContinuationInner(
    cachedInner: Record<string, unknown>,
    incomingInner: Record<string, unknown>,
    cont: V1Continuation,
): Record<string, unknown> {
    const out: Record<string, unknown> = { ...cachedInner };
    const incomingGc = incomingInner.generationConfig;
    const incomingGen = incomingGc && typeof incomingGc === "object" && !Array.isArray(incomingGc)
        ? (incomingGc as Record<string, unknown>)
        : {};
    const cachedGc = out.generationConfig;
    const hasCachedGen = cachedGc !== undefined && typeof cachedGc === "object" && !Array.isArray(cachedGc);
    const mergedGen: Record<string, unknown> = hasCachedGen ? { ...(cachedGc as Record<string, unknown>) } : {};
    // A stale token from a previous leg may sit at ANY location in the cached
    // inner — strip every spelling at both spots before splicing the fresh one
    // back, so the replayed inner carries exactly one token (or none, when it
    // rides the envelope meta). A leftover token at another location is itself
    // a deviation upstream would 400.
    for (const key of CONTINUATION_TOKEN_KEYS) {
        delete out[key];
        delete mergedGen[key];
    }
    for (const key of OUTPUT_BUDGET_KEYS) {
        const v = incomingGen[key];
        if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) continue;
        // These are aliases of one field, even if the client changed spelling between legs.
        for (const alias of OUTPUT_BUDGET_KEYS) if (alias !== key) delete mergedGen[alias];
        mergedGen[key] = v;
        break;
    }
    if (cont.location === "generationConfig") mergedGen[cont.key] = cont.value;
    if (hasCachedGen || Object.keys(mergedGen).length > 0) out.generationConfig = mergedGen;
    if (cont.location === "inner") out[cont.key] = cont.value;
    return out;
}

/** Remove any continuationToken / continuation_token from both envelope meta
 *  and inner request (root + generationConfig). Used when a continuation leg
 *  triggers an internal proxy-tool round-2 re-send whose contents diverge from
 *  the token's bound input. */
export function stripV1ContinuationTokens(
    inner: Record<string, unknown>,
    meta: Record<string, unknown>,
): { inner: Record<string, unknown>; meta: Record<string, unknown> } {
    const cleanMeta: Record<string, unknown> = { ...meta };
    const cleanInner: Record<string, unknown> = { ...inner };
    for (const key of CONTINUATION_TOKEN_KEYS) {
        delete cleanMeta[key];
        delete cleanInner[key];
    }
    const gc = cleanInner.generationConfig;
    if (gc && typeof gc === "object" && !Array.isArray(gc)) {
        const nextGc: Record<string, unknown> = { ...(gc as Record<string, unknown>) };
        let removed = false;
        for (const key of CONTINUATION_TOKEN_KEYS) {
            if (key in nextGc) {
                delete nextGc[key];
                removed = true;
            }
        }
        if (removed) cleanInner.generationConfig = nextGc;
    }
    return { inner: cleanInner, meta: cleanMeta };
}

// #6457: a CloudCode/Antigravity `requestType=checkpoint` background side
// request packs the FULL uncompressed local history into inner.contents.
// Forwarding it verbatim past the upstream window is a guaranteed 400 ("input
// token count exceeds the maximum number of tokens") that Antigravity treats as
// fatal — it terminates the whole agent loop. Shrink the contents to fit a token
// budget: keep the first user instruction (the anchor — the original task) plus
// the most recent contiguous tail that fits, role-alternation-safe at the join
// (two consecutive same-role entries are rejected by Gemini). A pathological
// single giant anchor that alone exceeds the budget is returned alone with
// fits=false so the caller blocks it (413) instead of forwarding a guaranteed 400.
interface V1TruncateResult {
    contents: Array<Record<string, unknown>>;
    truncated: boolean;
    fits: boolean;
}

interface V1BillingOpts {
    imageBilling: ResolvedImageBilling;
    imageTokenCap?: number;
}

const HANDLED_PART_KEYS = new Set([
    "text",
    "thought",
    "thoughtSignature",
    "thought_signature",
    "signature",
    "inlineData",
    "inline_data",
    "fileData",
    "file_data",
    "functionCall",
    "function_call",
    "functionResponse",
    "function_response",
]);

function v1RemoteImageCost(configuredCap?: number): number {
    const cap = imageTokenCapEnv()
        ?? (typeof configuredCap === "number" && Number.isInteger(configuredCap) && configuredCap > 0 ? configuredCap : 0);
    return cap > 0 ? Math.min(REMOTE_IMAGE_TOKENS, cap) : REMOTE_IMAGE_TOKENS;
}

function v1InlineDataTokens(val: unknown, billing: V1BillingOpts): number {
    if (!val || typeof val !== "object" || Array.isArray(val)) return 0;
    const obj = val as Record<string, unknown>;
    const data = typeof obj.data === "string" ? obj.data : undefined;
    const mime = typeof obj.mimeType === "string" ? obj.mimeType : typeof obj.mime_type === "string" ? obj.mime_type : undefined;
    if (data !== undefined) {
        if (isTextInlineMime(mime)) {
            return estimateBase64TextTokens(data) + (mime ? defaultCountTokens(mime) * 2 : 0) + 16;
        }
        // Align with sideRequestGuard's Google image billing (base64ImageCost
        // in pixels or bytes mode + optional cap) plus mime text and a small
        // structural cushion, without stringifying multi-MB base64 blobs.
        return base64ImageCost(data, billing.imageBilling, billing.imageTokenCap) + (mime ? defaultCountTokens(mime) * 2 : 0) + 16;
    }
    return defaultCountTokens(JSON.stringify(obj));
}

function v1FileDataTokens(val: unknown, billing: V1BillingOpts): number {
    if (!val || typeof val !== "object" || Array.isArray(val)) return 0;
    const obj = val as Record<string, unknown>;
    const uri = typeof obj.fileUri === "string" ? obj.fileUri : typeof obj.file_uri === "string" ? obj.file_uri : undefined;
    const mime = typeof obj.mimeType === "string" ? obj.mimeType : typeof obj.mime_type === "string" ? obj.mime_type : undefined;
    if (uri !== undefined) {
        let mediaTokens: number;
        let uriTextTokens = 0;
        if (uri.startsWith("data:")) {
            const i = uri.indexOf("base64,");
            if (i >= 0) {
                mediaTokens = base64ImageCost(uri.slice(i + "base64,".length), billing.imageBilling, billing.imageTokenCap);
                uriTextTokens = defaultCountTokens(uri.slice(0, i + "base64,".length));
            } else {
                mediaTokens = v1RemoteImageCost(billing.imageTokenCap);
                uriTextTokens = defaultCountTokens(uri);
            }
        } else {
            mediaTokens = v1RemoteImageCost(billing.imageTokenCap);
            uriTextTokens = defaultCountTokens(uri);
        }
        return mediaTokens + uriTextTokens + (mime ? defaultCountTokens(mime) : 0) + 16;
    }
    return defaultCountTokens(JSON.stringify(obj));
}

function v1FunctionResponseTokens(fr: unknown, allowNestedFr: boolean, billing: V1BillingOpts): number {
    if (allowNestedFr && fr && typeof fr === "object" && !Array.isArray(fr)) {
        const frObj = fr as Record<string, unknown>;
        if (Array.isArray(frObj.parts)) {
            let tokens = 0;
            for (const nested of frObj.parts) tokens += v1PartTokens(nested, false, billing);
            const { parts: _parts, ...rest } = frObj;
            tokens += defaultCountTokens(JSON.stringify(rest));
            return tokens;
        }
        return defaultCountTokens(JSON.stringify(frObj));
    }
    return defaultCountTokens(JSON.stringify(fr) ?? "");
}

function v1PartTokens(part: unknown, allowNestedFr: boolean, billing: V1BillingOpts): number {
    if (typeof part === "string") return defaultCountTokens(part);
    if (!part || typeof part !== "object") return 0;
    const p = part as Record<string, unknown>;
    let tokens = 0;
    if (typeof p.text === "string") tokens += defaultCountTokens(p.text);
    if (p.inlineData !== undefined) tokens += v1InlineDataTokens(p.inlineData, billing);
    if (p.inline_data !== undefined) tokens += v1InlineDataTokens(p.inline_data, billing);
    if (p.fileData !== undefined) tokens += v1FileDataTokens(p.fileData, billing);
    if (p.file_data !== undefined) tokens += v1FileDataTokens(p.file_data, billing);
    if (p.functionCall !== undefined) tokens += defaultCountTokens(JSON.stringify(p.functionCall) ?? "");
    if (p.function_call !== undefined) tokens += defaultCountTokens(JSON.stringify(p.function_call) ?? "");
    if (p.functionResponse !== undefined) tokens += v1FunctionResponseTokens(p.functionResponse, allowNestedFr, billing);
    if (p.function_response !== undefined) tokens += v1FunctionResponseTokens(p.function_response, allowNestedFr, billing);
    for (const [k, v] of Object.entries(p)) {
        if (HANDLED_PART_KEYS.has(k) || v === undefined) continue;
        tokens += defaultCountTokens(JSON.stringify(v) ?? "");
    }
    return tokens;
}

function v1ContentTokens(entry: Record<string, unknown>, billing: V1BillingOpts): number {
    const roleTokens = typeof entry.role === "string" ? defaultCountTokens(entry.role) : 0;
    const parts = entry.parts;
    if (typeof parts === "string") return roleTokens + defaultCountTokens(parts);
    if (!Array.isArray(parts)) return roleTokens;
    let tokens = roleTokens;
    for (const p of parts) tokens += v1PartTokens(p, true, billing);
    return tokens;
}

function hasFunctionResponse(entry: Record<string, unknown>): boolean {
    const parts = entry.parts;
    if (!Array.isArray(parts)) return false;
    return parts.some(
        (p) => p !== null && typeof p === "object" && (
            (p as Record<string, unknown>).functionResponse !== undefined
            || (p as Record<string, unknown>).function_response !== undefined
        ),
    );
}

/** Unified reader for camelCase `thoughtSignature` and snake_case `thought_signature`. */
export function readThoughtSignature(part: unknown): string | undefined {
    if (!part || typeof part !== "object") return undefined;
    const p = part as Record<string, unknown>;
    if (typeof p.thoughtSignature === "string" && p.thoughtSignature.length > 0) return p.thoughtSignature;
    if (typeof p.thought_signature === "string" && p.thought_signature.length > 0) return p.thought_signature;
    return undefined;
}

function contentHasThoughtSignature(entry: Record<string, unknown>): boolean {
    const parts = entry.parts;
    return Array.isArray(parts) && parts.some((p) => readThoughtSignature(p) !== undefined);
}

const SYSTEM_MESSAGE_PREAMBLE_RE = /^The following is a <SYSTEM_MESSAGE>[^\n]*\n?/i;
const SYSTEM_MESSAGE_BLOCK_RE = /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi;

function isPureSessionStartSystemMessage(entry: Record<string, unknown>): boolean {
    const parts = entry.parts;
    if (!Array.isArray(parts) || parts.length === 0) return false;
    const texts: string[] = [];
    for (const part of parts) {
        if (typeof part === "string") {
            if (part.trim().length > 0) texts.push(part);
            continue;
        }
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (
            p.inlineData !== undefined || p.inline_data !== undefined ||
            p.fileData !== undefined || p.file_data !== undefined ||
            p.functionCall !== undefined || p.function_call !== undefined ||
            p.functionResponse !== undefined || p.function_response !== undefined
        ) {
            return false;
        }
        if (typeof p.text === "string" && p.text.trim().length > 0) texts.push(p.text);
    }
    if (texts.length === 0) return false;
    const joined = texts.join("\n").trim();
    if (!/<SYSTEM_MESSAGE>/i.test(joined) || !/<\/SYSTEM_MESSAGE>/i.test(joined)) return false;
    const stripped = joined.replace(SYSTEM_MESSAGE_PREAMBLE_RE, "").replace(SYSTEM_MESSAGE_BLOCK_RE, "").trim();
    return stripped.length === 0;
}

const HEAD_TRUNCATE_MARKER = "[...truncated...]\n";

function headTruncateTextToBudget(text: string, maxTokens: number): string | null {
    const markerTok = defaultCountTokens(HEAD_TRUNCATE_MARKER);
    if (maxTokens <= markerTok + 1) return null;
    if (defaultCountTokens(text) <= maxTokens) return text;
    let lo = 0;
    let hi = text.length;
    let best = "";
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        let start = text.length - mid;
        // Avoid splitting a UTF-16 surrogate pair at the head cut.
        if (start > 0 && start < text.length) {
            const code = text.charCodeAt(start);
            if (code >= 0xdc00 && code <= 0xdfff) start += 1;
        }
        const candidate = HEAD_TRUNCATE_MARKER + text.slice(start);
        if (defaultCountTokens(candidate) <= maxTokens) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best.length > HEAD_TRUNCATE_MARKER.length ? best : null;
}

function headTruncateContentEntry(
    entry: Record<string, unknown>,
    entryBudget: number,
    billing: V1BillingOpts,
): Record<string, unknown> | null {
    if (entryBudget <= 0 || hasFunctionResponse(entry)) return null;
    const parts = entry.parts;
    if (!Array.isArray(parts) || parts.length === 0) return null;
    const roleTokens = typeof entry.role === "string" ? defaultCountTokens(entry.role) : 0;
    const mutableTextIndexes: number[] = [];
    let fixedTokens = roleTokens;
    for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        const isMutableText =
            p !== null &&
            typeof p === "object" &&
            typeof (p as Record<string, unknown>).text === "string" &&
            ((p as Record<string, unknown>).text as string).length > 0 &&
            (p as Record<string, unknown>).thought !== true &&
            readThoughtSignature(p) === undefined &&
            Object.keys(p as Record<string, unknown>).every((k) => k === "text");
        if (isMutableText) mutableTextIndexes.push(i);
        else fixedTokens += v1PartTokens(p, true, billing);
    }
    if (mutableTextIndexes.length === 0) return null;
    let remaining = entryBudget - fixedTokens;
    if (remaining <= defaultCountTokens(HEAD_TRUNCATE_MARKER) + 1) return null;
    const nextParts: unknown[] = parts.slice();
    const dropIndexes = new Set<number>();
    let keptAnyText = false;
    for (let k = mutableTextIndexes.length - 1; k >= 0; k--) {
        const idx = mutableTextIndexes[k]!;
        const p = parts[idx] as Record<string, unknown>;
        const text = p.text as string;
        const t = defaultCountTokens(text);
        if (t <= remaining) {
            remaining -= t;
            keptAnyText = true;
            continue;
        }
        if (!keptAnyText) {
            const cut = headTruncateTextToBudget(text, remaining);
            if (cut !== null) {
                nextParts[idx] = { ...p, text: cut };
                remaining = 0;
                keptAnyText = true;
                continue;
            }
        }
        dropIndexes.add(idx);
    }
    if (!keptAnyText) return null;
    const filteredParts = dropIndexes.size > 0 ? nextParts.filter((_, idx) => !dropIndexes.has(idx)) : nextParts;
    const out: Record<string, unknown> = { ...entry, parts: filteredParts };
    return v1ContentTokens(out, billing) <= entryBudget ? out : null;
}

// Keep the first and last user turns separate without inventing a model
// reply. Only plain text can be shortened. A tool exchange is indivisible.
function fitCheckpointPair(
    bridge: Record<string, unknown>,
    latest: Record<string, unknown>,
    budget: number,
    billing: V1BillingOpts,
): Array<Record<string, unknown>> {
    if (bridge.role !== "model" || hasFunctionResponse(bridge) || hasFunctionResponse(latest)) return [];
    if (Array.isArray(bridge.parts) && bridge.parts.some(p => p?.functionCall !== undefined || p?.function_call !== undefined)) return [];

    // Keep the latest instruction and its attachments intact whenever possible.
    const roomForBridge = budget - v1ContentTokens(latest, billing);
    if (roomForBridge > 0) {
        const shortened = headTruncateContentEntry(bridge, roomForBridge, billing);
        if (shortened) return [shortened, latest];
    }

    // Otherwise retain the newest suffix alongside the original reply or,
    // if that leaves too little room, the existing quarter-budget excerpt.
    const roomForLatest = budget - v1ContentTokens(bridge, billing);
    const suffix = headTruncateContentEntry(latest, roomForLatest, billing);
    if (suffix) return [bridge, suffix];
    const excerpt = headTruncateContentEntry(bridge, Math.floor(budget * 0.25), billing);
    if (!excerpt) return [];
    const last = headTruncateContentEntry(latest, budget - v1ContentTokens(excerpt, billing), billing);
    return last ? [excerpt, last] : [];
}

export function truncateV1ContentsForBudget(
    contents: unknown,
    budget: number,
    opts?: { model?: string; imageBilling?: ImageBillingMode; imageTokenCap?: number },
): V1TruncateResult {
    if (!Array.isArray(contents) || contents.length === 0) {
        const empty = Array.isArray(contents) ? (contents as Array<Record<string, unknown>>) : [];
        return { contents: empty, truncated: false, fits: true };
    }
    // Default to "bytes" when omitted to stay compatible with sideRequestGuard's default.
    const billing: V1BillingOpts = {
        imageBilling: opts?.imageBilling !== undefined ? resolveImageBilling(opts.imageBilling) : "bytes",
        imageTokenCap: opts?.imageTokenCap,
    };
    const all = contents as Array<Record<string, unknown>>;
    const total = all.reduce((s, c) => s + v1ContentTokens(c, billing), 0);
    if (total <= budget) return { contents: all, truncated: false, fits: true };
    // First non-functionResponse user instruction = the anchor (skipping pure SessionStart <SYSTEM_MESSAGE> injections).
    let anchorIdx = -1;
    let fallbackAnchorIdx = -1;
    for (let i = 0; i < all.length; i++) {
        if ((all[i] as { role?: unknown }).role === "user" && !hasFunctionResponse(all[i])) {
            if (fallbackAnchorIdx === -1) fallbackAnchorIdx = i;
            if (!isPureSessionStartSystemMessage(all[i])) {
                anchorIdx = i;
                break;
            }
        }
    }
    if (anchorIdx === -1) anchorIdx = fallbackAnchorIdx;
    const anchor = anchorIdx >= 0 ? all[anchorIdx] : undefined;
    const anchorTokens = anchor ? v1ContentTokens(anchor, billing) : 0;
    if (anchor && anchorTokens > budget) {
        // Pathological: the anchor alone exceeds the budget — nothing to shrink.
        return { contents: [anchor], truncated: true, fits: false };
    }
    const tailBudget = budget - anchorTokens;
    // Most recent contiguous tail that fits: walk backwards from the end, stop
    // at the first entry that would push the running total over the budget.
    const tail: Array<Record<string, unknown>> = [];
    let tailTokens = 0;
    const start = anchorIdx >= 0 ? anchorIdx + 1 : 0;
    for (let i = all.length - 1; i >= start; i--) {
        const t = v1ContentTokens(all[i], billing);
        if (tailTokens + t > tailBudget) break;
        tail.unshift(all[i]);
        tailTokens += t;
    }
    // Remove orphaned responses and repeated roles at the join first. A lone
    // user turn can fit by itself and still need a shortened model turn.
    while (tail.length > 0 && (hasFunctionResponse(tail[0]) || (anchor && tail[0]!.role === anchor.role))) {
        tail.shift();
    }
    if (tail.length === 0 && start < all.length && tailBudget > 0) {
        const lastIdx = all.length - 1;
        const lastEntry = all[lastIdx]!;
        if (!anchor || lastEntry.role !== anchor.role) {
            const cutLast = headTruncateContentEntry(lastEntry, tailBudget, billing);
            if (cutLast !== null) tail.push(cutLast);
        } else if (lastIdx > start) {
            tail.push(...fitCheckpointPair(all[lastIdx - 1]!, lastEntry, tailBudget, billing));
        }
    }
    const result = anchor ? [anchor, ...tail] : tail;
    // Gemini 3+/4+ (or signed conversations) require a thoughtSignature on every
    // retained model content's leading functionCall. Stamp the documented bypass
    // value across all retained model entries with unsigned functionCalls; leaves
    // existing signatures and Claude models untouched.
    const signing = all.some(contentHasThoughtSignature);
    for (let i = 0; i < result.length; i++) {
        const entry = result[i];
        if (entry.role !== "model" || !Array.isArray(entry.parts)) continue;
        const signedParts = signLeadingFunctionCall(entry.parts as GooglePart[], { model: opts?.model, signing });
        if (signedParts !== entry.parts) {
            result[i] = { ...entry, parts: signedParts };
        }
    }
    const resultTokens = result.reduce((s, c) => s + v1ContentTokens(c, billing), 0);
    return { contents: result, truncated: true, fits: result.length > 0 && resultTokens <= budget };
}

// Inbound unwrap: pull the GenerateContentResponse out of `response`. No-op when
// not enveloped, so repeated application and non-v1 traffic pass through intact.
export function unwrapV1ResponseJson(json: string, observe?: (obj: Record<string, unknown>) => void): string {
    try {
        const obj = JSON.parse(json) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            const o = obj as Record<string, unknown>;
            observe?.(o);
            const resp = o.response;
            if (resp && typeof resp === "object" && !Array.isArray(resp)) {
                const inner = resp as Record<string, unknown>;
                let forwarded: Record<string, unknown> | undefined;
                for (const key of CONTINUATION_TOKEN_KEYS) {
                    const v = o[key];
                    if (v !== undefined && inner[key] === undefined) {
                        forwarded ??= { ...inner };
                        forwarded[key] = v;
                    }
                }
                return JSON.stringify(forwarded ?? inner);
            }
        }
    } catch { /* not JSON */ }
    return json;
}

function isV1ResponseEnvelope(json: string): boolean {
    try {
        const obj = JSON.parse(json) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            const resp = (obj as Record<string, unknown>).response;
            return resp !== undefined && typeof resp === "object" && !Array.isArray(resp);
        }
    } catch { /* not JSON */ }
    return false;
}

// Outbound wrap: bare GenerateContentResponse → envelope. Idempotent and
// pass-through for already-enveloped / non-JSON frames.
export function wrapV1ResponseJson(json: string): string {
    if (isV1ResponseEnvelope(json)) return json;
    try {
        const obj = JSON.parse(json) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            const o = obj as Record<string, unknown>;
            // #6964: a top-level `error` frame is a gRPC-gateway stream error, NOT a
            // GenerateContentResponse — wrapping it in `response` hides the error from
            // the client (no top-level `error`, no `candidates`) and the whole turn dies
            // silently as a blank message. Pass it through in its native top-level shape.
            if ("error" in o && !("candidates" in o) && !("usageMetadata" in o)) return json;
            const envelope: Record<string, unknown> = { response: obj, traceId: "", metadata: {} };
            for (const key of CONTINUATION_TOKEN_KEYS) {
                if (o[key] !== undefined) envelope[key] = o[key];
            }
            return JSON.stringify(envelope);
        }
    } catch { /* not JSON */ }
    return json;
}

// Rewrite a single SSE frame's complete data payload: SSE joins multiple
// `data:` fields with newlines before dispatch. Only JSON objects needing an
// envelope change are touched; other payloads and non-data fields stay intact.
function mapDataPayload(frame: string, fn: (payload: string) => string): string {
    const lines = frame.split("\n");
    const data: string[] = [];
    let firstData = -1;
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith("data:")) {
            if (firstData < 0) firstData = i;
            data.push(lines[i].charAt(5) === " " ? lines[i].slice(6) : lines[i].slice(5));
        }
    }
    if (firstData < 0) return frame;
    const payload = data.join("\n").trim();
    if (payload === "" || payload === "[DONE]") return frame;
    const mapped = fn(payload);
    if (mapped === payload) return frame;
    lines[firstData] = "data: " + mapped;
    return lines.filter((line, index) => index === firstData || !line.startsWith("data:")).join("\n");
}

export function unwrapV1SseFrame(frame: string, observe?: (obj: Record<string, unknown>) => void): string {
    return mapDataPayload(frame, json => unwrapV1ResponseJson(json, observe));
}

export function wrapV1SseFrame(frame: string): string {
    return mapDataPayload(frame, wrapV1ResponseJson);
}

// Inbound stream transform: unwrap each upstream v1internal frame (SSE) or the
// whole JSON body. Mode is decided by the first non-whitespace byte (`{` → one
// JSON document, otherwise SSE framed by blank lines), mirroring the google
// adapter's own heuristic. Pass-through when nothing is enveloped.
export function v1UnwrapStream(stream: ReadableStream<Uint8Array>, observe?: (obj: Record<string, unknown>) => void): ReadableStream<Uint8Array> {
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const framer = createSseFramer(true);
    let pending: string[] = [];
    let mode: "unknown" | "sse" | "json" = "unknown";
    const flushSse = (text: string, controller: TransformStreamDefaultController<Uint8Array>) => {
        for (const frame of framer.push(text)) {
            controller.enqueue(encoder.encode(unwrapV1SseFrame(frame, observe)));
        }
    };
    return stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            const text = decoder.decode(chunk, { stream: true });
            if (mode === "sse") { flushSse(text, controller); return; }
            pending.push(text);
            if (mode === "unknown") {
                // Earlier chunks contain only whitespace. Inspect the new
                // chunk once, without joining or rescanning that prefix.
                const lead = text.replace(/^[\uFEFF\s]+/, "");
                if (lead.length > 0) mode = lead.startsWith("{") ? "json" : "sse";
            }
            if (mode === "sse") {
                for (const part of pending) flushSse(part, controller);
                pending = [];
            }
        },
        flush(controller) {
            const tail = decoder.decode();
            // Preserve the old EOF mapping: any last split CR and decoder
            // residual belong to one final payload, with no invented delimiter.
            const buf = mode === "sse"
                ? [...framer.push(tail), ...framer.finish()].join("")
                : finalizeSseLineEndings(pending.join("") + tail);
            if (buf.trim().length === 0) return;
            if (mode === "json") controller.enqueue(encoder.encode(unwrapV1ResponseJson(buf.trim(), observe)));
            else controller.enqueue(encoder.encode(unwrapV1SseFrame(buf, observe)));
        },
    }));
}
