import http from "node:http";
import {
    preflightHoldGraceMs as knobPreflightHoldGraceMs,
    requestWatchdogBudgetMs as knobRequestWatchdogBudgetMs,
    streamKeepAliveMs as knobStreamKeepAliveMs,
} from "../knobs.js";
import { maskUrlForLog } from "../log-mask.js";
import type { WireProtocol } from "../util.js";
import type { Prepared } from "./prepared.js";

// #806: request-scoped IDLE watchdog. A wedged request (accepted, logged
// "forward", then never dispatched/answered) had NO deadline of its own —
// undici timeouts don't apply across CONNECT tunnels and bili's fetch timer
// only arms once fetchWithTimeout is entered. Armed at ACCEPT (before handle());
// fires when the response goes silent for the whole budget. IDLE, not total:
// every res.write re-arms, so long healthy streams survive. Firing aborts the
// in-flight upstream fetch via the controller forward()/preflight registered on
// the response — closing the response alone would NOT abort it (the close
// handler only aborts when !writableEnded), leaving a zombie fetch holding its
// socket for the full upstream idle timeout.
export const requestAborts = new WeakMap<http.ServerResponse, AbortController>();

export function registerRequestAbort(res: http.ServerResponse, ac: AbortController): void {
    // 取消可能已在 preflight 与 relay 交接前发生，close 事件不会重放。
    if (requestAborts.get(res)?.signal.aborted || res.destroyed || res.writableEnded || res.socket?.destroyed) ac.abort();
    requestAborts.set(res, ac);
}

export function requestWatchdogBudgetMs(): number {
    return knobRequestWatchdogBudgetMs();
}

// Test seam (#3091, mirrors #1770 in fetch-util): stretch the request
// watchdog's WALL-CLOCK fire delay without changing its logical budget.
// Asserting "a healthy stream longer than the idle budget survives" against
// real-timer scheduling is nondeterministic under host load — the fake
// upstream's pacing tick, the proxy's forward writes and the expired watchdog
// timer share ONE event loop, and under CPU starvation (observed on
// windows/node-24 CI) the timer phase can fire before the next byte reaches
// the client, cutting a healthy stream no matter how wide the nominal margin.
// null = production behavior (inert by default).
let requestWatchdogDelayOverrideMs: number | null = null;
export function _setRequestWatchdogDelayForTest(ms: number | null): void {
    requestWatchdogDelayOverrideMs = ms;
}

// Test seam (#3091): how many times the watchdog has re-armed on a write since
// the last reset — a deterministic observation of the re-arm-per-write wiring
// that wall-clock survival assertions cannot pin reliably under load. This is
// what keeps "idle, not total-time" testable once the wall clock is decoupled.
let requestWatchdogRearmCount = 0;
export function _requestWatchdogRearmCountForTest(): number {
    return requestWatchdogRearmCount;
}
export function _resetRequestWatchdogSeamsForTest(): void {
    requestWatchdogDelayOverrideMs = null;
    requestWatchdogRearmCount = 0;
}

export function armRequestWatchdog(req: http.IncomingMessage, res: http.ServerResponse, log: (level: string, msg: string) => void): void {
    const budgetMs = requestWatchdogBudgetMs();
    if (!Number.isFinite(budgetMs) || budgetMs <= 0) return; // operator opted out
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const fire = (): void => {
        timer = undefined;
        if (res.writableEnded || res.destroyed || !res.socket || res.socket.destroyed) return;
        const secs = Math.round((Date.now() - startedAt) / 1000);
        log("error", `[watchdog] ${req.method ?? "?"} ${maskUrlForLog(req.url ?? "")} produced no output for ${secs}s (idle budget ${Math.round(budgetMs / 1000)}s) — closing the request so the client can fail fast instead of hanging forever`);
        requestAborts.get(res)?.abort();
        try {
            if (!res.headersSent) {
                res.writeHead(504, { "content-type": "application/json", "connection": "close" });
                res.end(JSON.stringify({ error: { type: "gateway_timeout", message: `billion-context watchdog: no output within ${Math.round(budgetMs / 1000)}s; retry the request` } }));
            } else if (!res.writableEnded) {
                if (typeof res.destroy === "function") {
                    if (!res.destroyed) res.destroy();
                } else {
                    res.end();
                }
            }
        } catch { /* client already gone */ }
    };
    const arm = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(fire, requestWatchdogDelayOverrideMs ?? budgetMs);
        timer.unref?.();
    };
    // Re-arm on every byte written toward the client. Bind the original so the
    // patch is transparent to backpressure (returns the same boolean) and works
    // with any write signature (string/Buffer/Uint8Array, encoding, callback).
    const origWrite = res.write.bind(res);
    res.write = ((...args: Parameters<typeof origWrite>) => {
        arm();
        requestWatchdogRearmCount += 1;
        return origWrite(...args);
    }) as typeof res.write;
    res.on("close", () => { if (timer) clearTimeout(timer); });
    arm();
}

// #568: preflight compression sends ZERO bytes to the client while it runs, so
// undici's default headersTimeout (300s) kills any multi-round compression that
// crosses it — the proxy then aborts on the detected disconnect and the client
// retries into the same wall (5-minute death loop). Once the work outlives this
// grace period the response is committed early (200 + protocol framing) and the
// client is held with periodic keep-alive bytes until the real response exists.
// 30s protects every client whose header deadline exceeds 30s (undici's 300s
// default included); shorter preflights keep full status-code fidelity.
const PREFLIGHT_KEEPALIVE_MS = 15_000;

export function preflightHoldGraceMs(): number {
    return knobPreflightHoldGraceMs();
}

/** #568: commit the response early so a long preflight cannot lose the client
 *  to its header timeout. Streaming clients get an SSE stream with keep-alive
 *  comment lines (`: bili-preflight` — a spec-mandated no-op for every SSE
 *  consumer, same pattern as OpenAI's SSE pings); non-streaming clients get
 *  chunked JSON padded with whitespace (valid JSON padding). Each byte resets
 *  undici's bodyTimeout (inactivity-based), holding the client for the whole
 *  compression. Returns a stop() ending the keep-alive, or undefined when
 *  nothing could be committed (headers already sent / socket gone — the
 *  existing res "close" abort then handles cancellation). */
/** #8300 / #8286: the SSE frame the #568 / #1647 holds write. An SSE comment
 *  is the spec-level no-op every other wire accepts, but the Google wire has
 *  no comment concept: Antigravity CLI's Gemini parser fails the turn on one
 *  ("invalid stream chunk: : bili-keepalive"), and Google's own SDK pings are
 *  empty payloads, not comments. An empty Gemini chunk is inert for a native
 *  parser and still resets the client's inactivity timer, so the holds keep
 *  working there instead of being dropped. When preflight holds a v1internal
 *  stream before installV1ResponseFramer is attached, emit the enveloped empty
 *  frame (`{"response":{}}`). */
function keepaliveFrame(protocol: WireProtocol, name: string, v1Wrapped = false): string {
    if (protocol === "google") {
        return v1Wrapped ? "data: {\"response\":{}}\n\n" : "data: {}\n\n";
    }
    return `: bili-${name}\n\n`;
}

export function beginPreflightHold(res: http.ServerResponse, prepared: Prepared, log: (level: string, msg: string) => void, v1Meta?: Record<string, unknown>): (() => void) | undefined {
    if (res.headersSent || res.destroyed || res.writableEnded) return undefined;
    const sid = prepared.session.id;
    const keepAlive = prepared.stream ? keepaliveFrame(prepared.protocol, "preflight", v1Meta !== undefined || prepared.sideV1Wrapped === true) : " ";
    try {
        if (prepared.stream) {
            res.writeHead(200, {
                "content-type": "text/event-stream",
                "cache-control": "no-cache",
                "x-accel-buffering": "no",
                "x-bili-preflight": "compressing",
            });
        } else {
            res.writeHead(200, { "content-type": "application/json", "x-bili-preflight": "compressing" });
        }
    } catch {
        return undefined;
    }
    log("info", `[${sid}] preflight still running after ${preflightHoldGraceMs()}ms grace — committed early ${prepared.stream ? "SSE" : "JSON"} headers + keep-alive to hold the client (#568)`);
    try {
        res.write(keepAlive);
    } catch { /* client gone */ }
    const iv = setInterval(() => {
        try {
            res.write(keepAlive);
        } catch {
            clearInterval(iv);
        }
    }, PREFLIGHT_KEEPALIVE_MS);
    return () => clearInterval(iv);
}

// #1647: sibling of the #568 hold, covering the STREAMING phase. After the 2xx
// commit, bili keeps consuming upstream bytes that never reach the client — the
// rewriter/strip pipes swallow SSE comment pings (`: ping`, which llama.cpp &
// friends emit precisely to keep intermediate hops alive), and the
// fake-completion backstop + compress loop buffer whole rounds before emitting.
// The CLIENT-side undici default bodyTimeout (300s, inactivity-based; Node's
// built-in fetch cannot override it per-request) then kills any prefill longer
// than 300s even though leg 2 (#551/#556) survived it — and wrappers misread
// that death as a dead proxy and silently re-send DIRECT (losing compression).
// Hold the client exactly like #568 does: while zero bytes reach the socket,
// emit one SSE comment line (a spec-mandated no-op for every SSE consumer).
// Armed once per response at the 2xx commit point; self-clears on res close,
// so no stop() needs threading through the pipe branches below. Safe under any
// framing: content-length is a hop header stripped from respHeaders, so the
// response is always chunked downstream.
function streamKeepaliveMs(): number {
    return knobStreamKeepAliveMs();
}

export function beginStreamKeepalive(res: http.ServerResponse, sid: string, log: (level: string, msg: string) => void, protocol: WireProtocol = "anthropic", v1Wrapped = false): void {
    const idleMs = streamKeepaliveMs();
    if (idleMs <= 0 || res.destroyed || res.writableEnded) return;
    const sock = res.socket;
    if (!sock) return;
    let baseline = sock.bytesWritten;
    let warned = false;
    let stopped = false;
    // Line-boundary guard: an SSE comment is a no-op ONLY when it starts at a
    // line boundary. Every processed pipe in this file re-emits whole events,
    // but the raw pipeThrough lanes (title-gen, classifier bypass,
    // ACP_NO_INJECT_TOOL — server.ts !useRewriter branch) forward upstream
    // chunks verbatim, so a partial `data:` line can sit un-terminated on the
    // wire when the interval fires. Injecting a comment there splices it into
    // the client's JSON. Track the last byte written and skip the beat while
    // mid-line; the 300s budget tolerates skips, corruption does not.
    // `__biliKeepaliveBoundary` (on the res) is the live boundary state so a
    // second arming on the same res shares one truth; undefined = not yet patched.
    const anyRes = res as unknown as { __biliKeepaliveBoundary?: boolean };
    let origWrite: typeof res.write;
    if (anyRes.__biliKeepaliveBoundary === undefined) {
        origWrite = res.write.bind(res);
        anyRes.__biliKeepaliveBoundary = true; // headers just committed — at a boundary
        res.write = ((...args: Parameters<typeof origWrite>) => {
            const chunk = args[0];
            try {
                if (typeof chunk === "string") {
                    if (chunk.length > 0) anyRes.__biliKeepaliveBoundary = chunk.endsWith("\n");
                } else if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
                    if (chunk.length > 0) anyRes.__biliKeepaliveBoundary = chunk[chunk.length - 1] === 0x0a;
                }
            } catch { /* observation must never break the write */ }
            return origWrite(...args);
        }) as typeof res.write;
    }
    const stop = (): void => {
        if (stopped) return;
        stopped = true;
        clearInterval(iv);
        res.removeListener("close", stop);
    };
    res.once("close", stop);
    // Check cadence: idleMs/3 keeps worst-case gap-to-first-keepalive well
    // inside the threshold even with timer drift; the 50ms floor only matters
    // for tiny opt-in values (tests / exotic setups).
    const iv = setInterval(() => {
        try {
            if (res.destroyed || res.writableEnded || !res.socket) {
                stop();
                return;
            }
            const written = res.socket.bytesWritten;
            if (written > baseline) {
                baseline = written;
                return;
            }
            // Mid-line: skip this beat. No baseline mutation, so the next tick
            // re-checks; when the pending line completes, its own write flips
            // the flag and keep-alives resume. (Note: a keep-alive write itself
            // bumps bytesWritten, so the following tick sees "progress" and
            // skips — effective cadence ≈ 2×interval. Harmless vs the 300s
            // budget; noted here so the 2× isn't mistaken for a bug.)
            if (anyRes.__biliKeepaliveBoundary === false) return;
            res.write(keepaliveFrame(protocol, "keepalive", v1Wrapped));
            if (!warned) {
                warned = true;
                log("info", `[${sid}] stream silent ${idleMs}ms — holding client with SSE keep-alive comments past its undici body timeout (#1647)`);
            }
        } catch {
            stop();
        }
    }, Math.max(50, Math.floor(idleMs / 3)));
}
