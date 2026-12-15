import { learnedImageReserve } from "../cache-ledger.js";
import { findRoute, resolveConfiguredOutputLimit, type ProxyOptions } from "../config.js";
import { countImagesInParsedBody, countImagesInRawBody, imageTokensInParsedBody, imageTokensInRawBody, resolveImageBilling, upstreamHost, type ResolvedImageBilling } from "../image-tokens.js";
import { peekRegistryOutputLimit } from "../registry.js";
import type { Session } from "../session.js";
import { launcherMaxOutput } from "./context-window.js";
import { imageBillingEnv } from "../knobs.js";

// #767/#1843: per-request image billing mode — env BILI_IMAGE_BILLING (live)
// wins over the per-provider route entry, which wins over the global config
// level; "auto"/unset resolves to pixels for every host (#1843 L2). Every
// payload-size decision below consults this so one over-estimate cannot block
// all of them at once.
export function imageBillingFor(opts: ProxyOptions, upstreamUrl: string | undefined): ResolvedImageBilling {
    const configured = imageBillingEnv() ?? findRoute(opts.routes, upstreamUrl)?.imageBilling ?? opts.imageBilling ?? "auto";
    return resolveImageBilling(configured, upstreamUrl);
}

// #1843 L3: per-request per-image token ceiling — per-route imageTokenCap wins
// over the global config level; env BILI_IMAGE_TOKEN_CAP wins over both (the
// env tier is applied inside image-tokens.ts so callers only resolve config).
// 0 = no cap.
export function imageTokenCapFor(opts: ProxyOptions, upstreamUrl: string | undefined): number {
    return findRoute(opts.routes, upstreamUrl)?.imageTokenCap ?? opts.imageTokenCap ?? 0;
}

// #1843 L1: the IMAGE-channel reserve for a payload — the prior-based estimate
// (pixels/bytes per the resolved billing + cap) upgraded to LEARNED truth when
// this session holds fresh usage-learned evidence for this route (per-image
// cost x current image count), else the prior unchanged. Every window gate
// consumes its image mass through here so one learning layer serves them all.
export function imageReserveFor(
    session: Session,
    protocol: "anthropic" | "openai" | "responses" | "google",
    body: unknown,
    opts: ProxyOptions,
    upstreamUrl: string | undefined,
    model?: string,
): number {
    const billing = imageBillingFor(opts, upstreamUrl);
    const cap = imageTokenCapFor(opts, upstreamUrl);
    const raw = typeof body === "string" || Buffer.isBuffer(body);
    const prior = raw
        ? imageTokensInRawBody(protocol, body as string | Buffer, billing, cap)
        : imageTokensInParsedBody(protocol, body, billing, cap);
    if (prior <= 0) return prior;
    const nImages = raw ? countImagesInRawBody(protocol, body as string | Buffer) : countImagesInParsedBody(protocol, body);
    if (nImages <= 0) return prior;
    const bodyModel =
        !raw && body && typeof body === "object" && typeof (body as Record<string, unknown>).model === "string"
            ? ((body as Record<string, unknown>).model as string)
            : undefined;
    const resolvedModel =
        model || bodyModel || (typeof session.metadata?.lastModel === "string" ? session.metadata.lastModel : undefined);
    // Pass the payload's own prior so the learned value is bounded against it (#4153):
    // without this a poisoned learned cost sails past every window gate unclamped.
    return learnedImageReserve(session, upstreamHost(upstreamUrl), nImages, `${billing}:${cap}`, cap, prior, resolvedModel) ?? prior;
}

// #924: one-time-per-model log for the output-budget fallback (request carries
// no budget → configured/registry max output) — same pattern as windowSourceLogged.
export const headroomFallbackLogged = new Set<string>();

// #2096: dedupe the post-reservation effective-window line per model|value —
// the reserved window varies per request (max_tokens), so key on both.
export const headroomEffectiveLogged = new Set<string>();

// #1840: best-known OUTPUT ceiling for the request's model, resolved through
// the SAME source chain (and rank order) the output-headroom fallback uses
// (#955 runtime-info > #971 launcher channel > #924 operator-declared route
// value > #853 models.dev registry, cache-only with bundled-snapshot floor).
// Consumed as the #546/#1665 restore floor in restoreOutputBudget: a poisoned
// or missing high-water must not pin the session to a death-rattle budget when
// ANY source knows the model can do more. One resolution for "this model's
// output ceiling" keeps the reservation and the restore from ever disagreeing.
export function resolveKnownOutputCeiling(
    _headers: Record<string, string | string[] | undefined>,
    parsed: Record<string, unknown>,
    routes: ProxyOptions["routes"],
    upstreamUrl: string | undefined,
    _sessionHeaderName?: string,
    /** The route's already-resolved model, when the caller has one. Needed on
     *  wires that carry the model in the URL path and not in the body
     *  (Anthropic-on-Vertex: `/publishers/anthropic/models/<model>:rawPredict`),
     *  where reading `parsed.model` alone would floor the restore target. */
    resolvedModel?: string,
): number | undefined {
    const model = resolvedModel !== undefined && resolvedModel.length > 0
        ? resolvedModel
        : typeof parsed.model === "string" && parsed.model.length > 0 ? parsed.model : undefined;
    if (!model) return undefined;
    const launcherMax = launcherMaxOutput(model);
    if (typeof launcherMax === "number" && launcherMax > 0) return launcherMax;
    const cfgOut = resolveConfiguredOutputLimit(routes, upstreamUrl, model);
    if (cfgOut !== undefined && cfgOut > 0) return cfgOut;
    let host: string | undefined;
    try { host = upstreamUrl !== undefined ? new URL(upstreamUrl).host : undefined; } catch { host = undefined; }
    return peekRegistryOutputLimit(model, host);
}
