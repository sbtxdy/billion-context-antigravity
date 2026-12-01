import { fetchWithTimeout } from "./fetch-util.js";
import { proxyDispatcher } from "./upstream-proxy.js";
import type { WireProtocol } from "./util.js";
import { appendTrailingUserText } from "./wire-body.js";
// #732/#821 ran this retry for the compress loop, which owns the request body
// AND the response framing. The plugin pipe (plugin mode, and proxy-mode chat
// SSE that skipped compress injection) owns neither: it forwards the agent's
// own body and passes the upstream stream through byte-identically, so a turn
// that ends with nothing visible — the render-tag echo case, where the tag
// filter empties the only text block — reaches the host as an empty completed
// turn and the host aborts it. The pipe can still re-issue the SAME body
// (plus this nudge) because it holds the upstream URL and the forwarded
// headers, and it can splice the retry's content into the open client stream.
// Bounded by the configured degenerate budget (compress.degenerateRetry.
// maxAttempts, default 1 — pre-#7666 behavior); the body mutation never
// touches session state, so each nudge is neither persisted nor replayed on
// the client's next request.
// Wording covers BOTH retry shapes: the empty-turn shape (#732/#821) and the
// draft-tail shape (#2303, visible prose ending in a compression-draft closing
// tag) — both are "ended without a tool call", and both need the same push:
// issue the pending action or state the final answer explicitly.
export const DEGENERATE_RETRY_NUDGE =
    "[billion-context] Your previous response ended without a tool call. Continue now: take your next concrete action — issue the tool call you were about to make, or state your final answer explicitly.";

/** #7666: built-in nudge rotation when the user configured no `nudges` list.
 *  Attempt i sends the i-th sentence (cycling), so repeated attempts do not
 *  present the model with a byte-identical prompt. Each sentence keeps the
 *  same contract as DEGENERATE_RETRY_NUDGE: push the pending action or an
 *  explicit final answer. */
export const DEFAULT_DEGENERATE_RETRY_NUDGES: readonly string[] = [
    DEGENERATE_RETRY_NUDGE,
    "Please continue with the unfinished task.",
    "You stopped before acting. Finish now: issue the pending tool call, or state your final answer in one line.",
];

/** The retry body: the forwarded body with the continuation nudge appended as a
 *  trailing user turn. Null when the body cannot carry one. */
export function injectContinuationNudge(protocol: WireProtocol, body: string | Buffer, model?: string, nudge: string = DEGENERATE_RETRY_NUDGE): string | null {
    return appendTrailingUserText(protocol, body, nudge, model);
}

interface ContinuationRetryOpts {
    protocol: WireProtocol;
    /** The body that was forwarded upstream (the agent's own, in plugin mode). */
    body: string | Buffer;
    /** Exact request model: isolates a matching KeyRing model refusal (throttle scope),
     *  and is threaded into the continuation nudge so Claude-through-Google targets keep
     *  tool_result-first part order (#5390). */
    model?: string;
    upstreamUrl: string;
    reqHeaders: Record<string, string>;
    proxyUrl?: string;
    dispatcher?: object;
    signal: AbortSignal;
    log: (level: string, msg: string) => void;
    /** Log prefix, normally the session id. */
    label: string;
    /** #7666: nudge sentence list for multi-attempt turns — attempt i sends
     *  nudges[i] (cycling when shorter than the budget). Absent/empty = the
     *  built-in DEFAULT_DEGENERATE_RETRY_NUDGES rotation. The budget itself
     *  (how many attempts) is enforced by the pipe, not here. */
    nudges?: readonly string[];
    /** #1884: re-sign the retry body before it hits the wire (armed re-sign
     *  lane only; undefined on unsigned traffic). The retry body carries an
     *  injected continuation nudge, so the previous signature is stale. */
    resign?: (headers: Record<string, string>, body: string | Buffer) => void;
    /** #3280: v1internal egress re-wrap — `body` above is the INNER request
     *  (the nudge needs top-level contents), so the retry goes out enveloped. */
    wrapBody?: (body: string | Buffer) => string | Buffer;
}

/** Build the re-request used when a turn ends with no visible output. Returns a
 *  function for the stream pipe: it yields the retry's response body, or null
 *  when the retry cannot be issued (unbuildable body, upstream error, client
 *  already gone) — the caller then passes the original empty turn through
 *  unchanged. */
export function makeContinuationRefetch(opts: ContinuationRetryOpts): () => Promise<ReadableStream<Uint8Array> | null> {
    const nudges = opts.nudges && opts.nudges.length > 0 ? opts.nudges : DEFAULT_DEGENERATE_RETRY_NUDGES;
    let attempt = 0;
    return async () => {
        if (opts.signal.aborted) return null;
        const attemptNudge = nudges[attempt % nudges.length];
        attempt += 1;
        const retryBody = injectContinuationNudge(opts.protocol, opts.body, opts.model, attemptNudge);
        if (retryBody === null) {
            opts.log("warn", `[${opts.label}] degenerate-terminal retry skipped: request body carries no turn array`);
            return null;
        }
        const wireRetryBody = opts.wrapBody ? opts.wrapBody(retryBody) : retryBody;
        try {
            const r = await fetchWithTimeout(
                opts.upstreamUrl,
                {
                    method: "POST",
                    headers: opts.reqHeaders,
                    body: wireRetryBody,
                    ...(opts.dispatcher ? { dispatcher: opts.dispatcher } : opts.proxyUrl ? { dispatcher: proxyDispatcher(opts.proxyUrl) } : {}),
                },
                undefined,
                opts.signal,
            );
            if (!r.response.ok || !r.response.body) {
                r.clearTimer();
                void r.response.body?.cancel().catch(() => undefined);
                opts.log("warn", `[${opts.label}] degenerate-terminal retry rejected (HTTP ${r.response.status}); passing the empty turn through`);
                return null;
            }
            const body = r.response.body as ReadableStream<Uint8Array>;
            r.stopIdleTimer();
            return body;
        } catch (e) {
            opts.log("warn", `[${opts.label}] degenerate-terminal retry failed (${e instanceof Error ? e.message : String(e)}); passing the empty turn through`);
            return null;
        }
    };
}
