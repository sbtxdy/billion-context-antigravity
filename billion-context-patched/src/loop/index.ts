export { runCompressLoop, executeProxyTool, MAX_LOOP_ROUNDS, failedCallSignature } from "./core.js";
export type {
    LoopCtx,
    RequestOptions,
    ParsedStreamEvent,
    CompressLoopAdapter,
    EmitCompletionOpts,
    ToolCallEmit,
    ExtractedTextTriggers,
} from "./core.js";
export { createGoogleAdapter } from "./adapter-google.js";
import { createGoogleAdapter } from "./adapter-google.js";
import type { CompressLoopAdapter } from "./core.js";

export function pickAdapter(
    protocol: "responses" | "openai" | "anthropic" | "google",
    requestBody: Record<string, unknown>,
    _textProtocol?: boolean,
    _responsesProjection?: unknown,
    _anthropicSystem?: unknown,
    _openaiSystem?: string,
    absorbName?: string,
    google?: { system?: string; model?: string; systemParts?: string[] },
    systemNotes?: string[],
    _streamErrorShape?: "protocol" | "completion",
    _anthropicCacheMarks?: Map<string, { type: "ephemeral" }>,
    _anthropicClientCacheControls?: Map<string, unknown>,
    _absorbArmed?: boolean,
): CompressLoopAdapter {
    if (protocol === "google") return createGoogleAdapter(requestBody, google?.system, absorbName, google?.model, systemNotes, google?.systemParts);
    throw new Error(`[acp-loop] unsupported protocol (Antigravity Google-only build): ${protocol}`);
}
