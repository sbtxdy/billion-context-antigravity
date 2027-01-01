import type { CompressionCore, Config, CoreMessage } from "acp-kernel";
import type { GooglePart } from "acp-kernel/wire";
import type { Session } from "./session.js";
import { effectiveAbsorbConfig, isProxyToolFor } from "./absorb.js";
import { executeProxyToolAsync } from "./loop/core.js";
import { deliveredRetrieve, inlineRetrieveTokens, planInlineRetrieve } from "./loop/retrieve-guard.js";
import { ccrEnabled, drainPendingRetrievals, retrieveToolName } from "./ccr-store.js";
import type { ReturnFeedback } from "./context-feedback.js";
import { runJsonRewriteAsync, type JsonToolCall, type RewriteCtx } from "./stream.js";
import { readThoughtSignature } from "./v1internal.js";
import { containsBiliInternalText, containsMarkerLineText, containsRenderTagText, containsToolCallEmissionText, stripAcpTags } from "./loop/tag-echo-filter.js";

export async function rewriteGoogleJsonResponseAsync(
    body: unknown, ctx: RewriteCtx & { model?: string }, signal?: AbortSignal, pending: ReturnFeedback[] = [],
): Promise<unknown> {
    // Parallel function calls share one response allowance. JSON has no
    // continuation loop, so the counter lives only for this rewrite.
    let used = 0;
    return runJsonRewriteAsync(rewriteGoogleJsonSteps(body, ctx, pending), async (call) => {
        const retrieve = ccrEnabled(ctx.session) && call.name === retrieveToolName(ctx.session);
        const argsText = retrieve ? JSON.stringify(call.args) : "";
        const plan = retrieve ? planInlineRetrieve(used, argsText, ctx.session, ctx.model, ctx.upstreamOrigin) : undefined;
        const result = await executeProxyToolAsync(call.name, call.args as Record<string, unknown>, ctx, call.id,
            undefined, signal, undefined, pending, plan?.replyTokens);
        if (plan && deliveredRetrieve(call.name, result)) used += inlineRetrieveTokens(argsText, result.text, plan.calFactor);
        return result.text;
    });
}

function* rewriteGoogleJsonSteps(body: unknown, ctx: RewriteCtx, pending: ReturnFeedback[]): Generator<JsonToolCall, unknown, string> {
    if (!body || typeof body !== "object") return body;
    const b = body as {
        candidates?: Array<{ content?: { role?: string; parts?: GooglePart[] }; finishReason?: string }>;
    };
    const candidate = b.candidates?.[0];
    const content = candidate?.content;
    const parts = content?.parts;
    if (!candidate || !content || !Array.isArray(parts)) return body;
    let converted = false;
    let sawReal = false;
    let promotedSignature: string | undefined;
    const noteParts: string[] = [];
    const keptParts: GooglePart[] = [];
    // Absorb signature in whole text (m00885): drop only when the request
    // actually instructed the model about absorb.
    const absorbArmed = effectiveAbsorbConfig(ctx.session, ctx.config)?.enabled === true;
    const containsEcho = (text: string): boolean => containsRenderTagText(text) || containsMarkerLineText(text) || containsBiliInternalText(text) || (absorbArmed && containsToolCallEmissionText(text));
    // Capture request evidence before a yielded proxy tool can change the context.
    const requestText = absorbArmed && parts.some(part => part && typeof part === "object"
        && (part as { thought?: boolean }).thought !== true
        && readThoughtSignature(part) === undefined
        && typeof part.text === "string" && containsEcho(part.text))
        ? JSON.stringify(ctx.messages) : undefined;
    for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        const fc = part.functionCall as { name?: unknown; args?: unknown; id?: unknown } | undefined;
        if (fc && typeof fc.name === "string" && isProxyToolFor(fc.name, ctx.session, ctx.config)) {
            converted = true;
            promotedSignature ??= readThoughtSignature(part);
            const args = fc.args !== null && typeof fc.args === "object" ? (fc.args as Record<string, unknown>) : {};
            noteParts.push(yield { name: fc.name, args, id: typeof fc.id === "string" ? fc.id : undefined });
            continue;
        }
        if (fc) sawReal = true;
        // #1960/KDD#10: thought parts and signed ordinary text are replayed
        // verbatim. Rewriting their text desyncs the signed payload; strip
        // prose only from unsigned, non-thought parts.
        if ((part as { thought?: boolean }).thought !== true
            && readThoughtSignature(part) === undefined
            && typeof part.text === "string" && containsEcho(part.text)) {
            ctx.log(`[tag-echo] stripped: non-stream google output ACP echo (render tags/markers/internal artifacts): ${part.text.slice(0, 120).replace(/\n/g, " ")}`);
            part.text = stripAcpTags(part.text, absorbArmed, requestText);
        }
        keptParts.push(part);
    }
    if (!converted) return body;
    // #1097: non-stream has no re-request to ride — retrieval full text rides
    // inline after the ack, same as the anthropic rewrite twin.
    for (const injection of drainPendingRetrievals(ctx.session, pending)) {
        if (typeof injection.text === "string") noteParts.push(injection.text);
    }
    // Gemini attaches thoughtSignature only to the first functionCall part in a
    // parallel-call turn; if a stripped proxy call carried it, promote it onto
    // the first surviving real functionCall part so client replay stays signed.
    if (sawReal && promotedSignature !== undefined) {
        const firstFcIdx = keptParts.findIndex((p) => p && typeof p === "object" && p.functionCall !== undefined);
        if (firstFcIdx >= 0) {
            const firstFc = keptParts[firstFcIdx]!;
            if (readThoughtSignature(firstFc) === undefined) {
                keptParts[firstFcIdx] = { ...firstFc, thoughtSignature: promotedSignature };
            }
        }
    }
    // The tool result is a NEW text part: an existing text part may carry a
    // thoughtSignature the client echoes back, and appending to its text would
    // leave the signature describing a string that no longer exists.
    const notePart: GooglePart =
        !sawReal &&
        promotedSignature !== undefined &&
        !keptParts.some((p) => readThoughtSignature(p) !== undefined)
            ? { text: noteParts.join("\n"), thoughtSignature: promotedSignature }
            : { text: noteParts.join("\n") };
    content.parts = [...keptParts, notePart];
    if (!sawReal) {
        candidate.finishReason = "STOP";
    }
    return body;
}

export type { CompressionCore, Config, CoreMessage, Session };
