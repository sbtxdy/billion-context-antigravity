import { loadConfigFile } from "../config/file.js";
import { log } from "../logger.js";
import { parseDurationField } from "../duration.js";

export const UPSTREAM_TIMEOUT_MS = 12 * 60 * 1000;
/** Total requests per replay attempt (initial + retries). */
export const REPLAY_MAX_ATTEMPTS = 3;
/** Default base backoff delay in ms; override tiers in knobs.replayBaseDelayMs. */
export const REPLAY_BASE_DELAY_MS = 1500;
/** Keep-alive reuse ceiling for PROXIED dispatchers (#1263). */
export const PROXY_KEEPALIVE_MAX_MS = 55_000;

/** Tiered raw number: the env var wins when SET (even empty/garbage — the
 *  caller applies the historical validation), else a finite number from the
 *  config file, else NaN (caller falls back to its default). */
function tNum(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined) return Number(envRaw);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

/** Like tNum but an empty-string env counts as UNSET (historical `if (!raw)` guards). */
export function tNumLoose(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined && envRaw !== "") return Number(envRaw);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

export function tInt(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined) return Number.parseInt(envRaw, 10);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

export function tIntLoose(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined && envRaw !== "") return Number.parseInt(envRaw, 10);
    return typeof fileValue === "number" && Number.isFinite(fileValue) ? fileValue : NaN;
}

/** Stagger knobs: env stays raw ms (programmatic / e2e pins); the config-file
 *  value accepts either raw ms numbers or human-readable durations parsed by
 *  the shared #3619 leaf ("15m", "2d", "1d12h" — bare numbers or unknown
 *  shapes fall through as NaN so callers see "not set"). */
export function staggerKnobMs(envName: string, fileValue: unknown): number {
    const envRaw = process.env[envName];
    if (envRaw !== undefined && envRaw !== "") return Number(envRaw);
    if (typeof fileValue === "number" && Number.isFinite(fileValue)) return fileValue;
    if (typeof fileValue === "string") {
        const ms = parseDurationField(fileValue);
        if (ms !== undefined) return ms;
    }
    return NaN;
}

function fileNetwork() {
    return loadConfigFile().network ?? {};
}

// --- network & timing (was BILI_*_MS / BILI_REPLAY_* env-only) ---

/** BILI_UPSTREAM_TIMEOUT_MS > network.upstreamTimeoutMs > 12 minutes. */
export function upstreamTimeoutMs(): number {
    const v = tNum("BILI_UPSTREAM_TIMEOUT_MS", fileNetwork().upstreamTimeoutMs);
    return Number.isInteger(v) && v > 0 ? v : UPSTREAM_TIMEOUT_MS;
}

/** BILI_UPSTREAM_FIRST_BYTE_MS > network.upstreamFirstByteMs > the RESOLVED
 *  upstreamTimeoutMs() — so unset = byte-identical to the single-phase
 *  watchdog for EVERY configuration, including deployments that raise
 *  BILI_UPSTREAM_TIMEOUT_MS above 12 min for >12-min local-model prefills
 *  (review on #5917 caught the first cut pinning the fallback to the 720000
 *  constant UPSTREAM_FIRST_BYTE_MS, which would have silently re-capped
 *  those deployments' first byte at 12 min). Phase-1 budget: request fully
 *  sent → first response byte. Bounds
 *  "upstream accepted the request but never answered" separately from mid-stream
 *  silence, which keeps the #1706/#1714 guarantee that long silent prefills are
 *  never truncated by default (#5904: a GPU-restart-cold sglang answered one
 *  fold in 73s, then accepted the next request and never answered — the turn sat
 *  silent until the client's 300s abort; the release gate sets 120000ms here to
 *  catch that wedge fast). */
export function upstreamFirstByteMs(): number {
    const v = tNum("BILI_UPSTREAM_FIRST_BYTE_MS", fileNetwork().upstreamFirstByteMs);
    return Number.isInteger(v) && v > 0 ? v : upstreamTimeoutMs();
}

/** BILI_CA_FILE > network.caFile > unset. Path to a PEM bundle of extra root CAs
 *  trusted by bili's OWN outbound upstream fetch — for security software doing
 *  HTTPS/encrypted-connection scanning (Kaspersky, enterprise DLP) or a corporate
 *  MITM proxy whose re-signed upstream cert Node's default trust (built-ins +
 *  NODE_EXTRA_CA_CERTS) rejects with SELF_SIGNED_CERT_IN_CHAIN (#3776). The PEM is
 *  MERGED with Node's built-in roots, never replacing them (#3776). */
export function upstreamCaFile(): string | undefined {
    const envRaw = process.env["BILI_CA_FILE"];
    if (envRaw !== undefined && envRaw !== "") return envRaw;
    const fileValue = fileNetwork().caFile;
    return typeof fileValue === "string" && fileValue !== "" ? fileValue : undefined;
}

/** BILI_REPLAY_RETRY_MAX > network.replayRetryMax > 3. */
export function replayMaxAttempts(): number {
    const v = tNum("BILI_REPLAY_RETRY_MAX", fileNetwork().replayRetryMax);
    return Number.isInteger(v) && v >= 1 ? v : REPLAY_MAX_ATTEMPTS;
}

/** BILI_REPLAY_RETRY_BASE_MS > network.replayRetryBaseMs > 1500. */
export function replayBaseDelayMs(): number {
    const v = tNum("BILI_REPLAY_RETRY_BASE_MS", fileNetwork().replayRetryBaseMs);
    return Number.isFinite(v) && v >= 0 ? v : REPLAY_BASE_DELAY_MS;
}

/** BILI_PREFLIGHT_EMERGENCY_DIGEST > network.emergencyDigest > false (owner decision
 *  2026-11-22: the #2383 CPU digest regime is a model-visible hard truncation —
 *  default off; "1"/"true" env or an explicit file true restores it). */
export function preflightEmergencyDigestEnabled(): boolean {
    const envRaw = process.env.BILI_PREFLIGHT_EMERGENCY_DIGEST;
    if (envRaw !== undefined) return envRaw === "1" || envRaw === "true";
    return fileNetwork().emergencyDigest === true;
}

// --- #4204 egress-side 429 throttle governor ---

const THROTTLE_429_MAX_CONSECUTIVE = 5;
const THROTTLE_429_BASE_DELAY_MS = 2_000;
const THROTTLE_429_MAX_DELAY_MS = 30_000;

/** BILI_THROTTLE_429 > network.throttle429Enabled > false. The egress 429
 *  governor (#4204) is OFF by default (#6639/#5853): upstream 429s are
 *  forwarded to the client untouched — the host owns the retry decision —
 *  and bili only warns in the log. Opt in ("1"/"true" here, or
 *  network.throttle429Enabled: true) for accounts where host retry storms
 *  pin a shared concurrency-style provider limit (#4204). Read per request
 *  so the switch flips live. */
export function throttle429Enabled(): boolean {
    const envRaw = process.env.BILI_THROTTLE_429;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    return fileNetwork().throttle429Enabled === true;
}

/** BILI_THROTTLE_429_MAX_CONSECUTIVE > network.throttle429MaxConsecutive > 5.
 *  Consecutive upstream 429s before the hold turns TERMINAL (local 424 answers
 *  outside every known SDK retry set, so hosts stop re-driving). */
export function throttle429MaxConsecutive(): number {
    const v = tInt("BILI_THROTTLE_429_MAX_CONSECUTIVE", fileNetwork().throttle429MaxConsecutive);
    return Number.isInteger(v) && v >= 1 ? v : THROTTLE_429_MAX_CONSECUTIVE;
}

/** BILI_THROTTLE_429_BASE_DELAY_MS > network.throttle429BaseDelayMs > 2000. */
export function throttle429BaseDelayMs(): number {
    const v = tNum("BILI_THROTTLE_429_BASE_DELAY_MS", fileNetwork().throttle429BaseDelayMs);
    return Number.isFinite(v) && v >= 0 ? v : THROTTLE_429_BASE_DELAY_MS;
}

/** BILI_THROTTLE_429_MAX_DELAY_MS > network.throttle429MaxDelayMs > 30000. */
export function throttle429MaxDelayMs(): number {
    const v = tNum("BILI_THROTTLE_429_MAX_DELAY_MS", fileNetwork().throttle429MaxDelayMs);
    return Number.isFinite(v) && v >= 0 ? v : THROTTLE_429_MAX_DELAY_MS;
}

/** BILI_THROTTLE_429_SCOPE > network.throttle429Scope > "credential". Hold
 *  granularity for marker-less upstream 429s (#5199/#5853 decision 1, option
 *  A): "credential" keeps #5696's conservative default — an unrecognized 429
 *  body (RPM/quota text, opaque relay rewrites) holds the whole
 *  origin+credential, freezing every model behind it; "model" keys that hold
 *  by the send's request model, for gateways that front many independently
 *  limited models behind one credential (LiteLLM/one-api/opencode.ai-style
 *  relays). Recognized KeyRing/bili-relay markers keep their own semantics in
 *  both modes; requests whose model cannot be identified stay
 *  credential-wide, so worst-case protection never widens beyond legacy.
 *  Read per settlement so the switch flips live. The value match is
 *  EXACT ("model"/"credential", case-sensitive): anything else — a typo
 *  like "models" or "Model" — silently falls back to "credential" with
 *  only this warn (once per distinct misspelling) to say so. */
let warnedThrottle429ScopeValues: Set<string> | undefined;
export function throttle429Scope(): "credential" | "model" {
    const env = process.env.BILI_THROTTLE_429_SCOPE;
    const raw = env !== undefined && env !== "" ? env : fileNetwork().throttle429Scope;
    if (raw !== "model" && raw !== "credential" && raw !== "" && raw !== undefined) {
        warnedThrottle429ScopeValues ??= new Set<string>();
        if (!warnedThrottle429ScopeValues.has(raw)) {
            warnedThrottle429ScopeValues.add(raw);
            log("warn", `[knobs] network.throttle429Scope: unrecognized value ${JSON.stringify(raw)} — expected exactly "credential" or "model"; falling back to "credential" (#5199). Unrecognized values never enable model-scoped holds.`);
        }
    }
    return raw === "model" ? "model" : "credential";
}

/** BILI_MAX_SHRINK_PER_COMPRESS > network.maxShrinkPerCompress > unset (no steering). */
export function maxShrinkPerCompress(): number | undefined {
    const v = tNum("BILI_MAX_SHRINK_PER_COMPRESS", fileNetwork().maxShrinkPerCompress);
    return Number.isFinite(v) && v > 0 && v <= 1 ? v : undefined;
}

/** BILI_REQUEST_WATCHDOG_MS > network.requestWatchdogMs > 2× upstream timeout. */
export function requestWatchdogBudgetMs(): number {
    const v = tNumLoose("BILI_REQUEST_WATCHDOG_MS", fileNetwork().requestWatchdogMs);
    return Number.isFinite(v) ? Math.floor(v) : 2 * upstreamTimeoutMs();
}

/** BILI_KEEP_ALIVE_TIMEOUT_MS > network.keepAliveTimeoutMs > 5000. */
export function keepAliveTimeoutMs(): number {
    const v = tNum("BILI_KEEP_ALIVE_TIMEOUT_MS", fileNetwork().keepAliveTimeoutMs);
    return Number.isInteger(v) && v > 0 ? v : 5_000;
}

/** BILI_CLIENT_ERROR_BACKSTOP_MS > network.clientErrorBackstopMs > 30000. */
export function clientErrorBackstopMs(): number {
    const v = tNum("BILI_CLIENT_ERROR_BACKSTOP_MS", fileNetwork().clientErrorBackstopMs);
    return Number.isInteger(v) && v >= 0 ? v : 30_000;
}

/** BILI_EXPOSURE_LOG_INTERVAL_MS > network.exposureLogIntervalMs; garbage → 3600000, 0 disables. */
export function exposureLogIntervalMs(): number {
    const v = tNum("BILI_EXPOSURE_LOG_INTERVAL_MS", fileNetwork().exposureLogIntervalMs);
    return Number.isInteger(v) ? Math.max(0, v) : 3_600_000;
}

const STREAM_KEEPALIVE_DEFAULT_MS = 15_000;

/** BILI_STREAM_KEEPALIVE_MS > network.streamKeepAliveMs > 15000 (0 disables the hold). */
export function streamKeepAliveMs(): number {
    const v = tNumLoose("BILI_STREAM_KEEPALIVE_MS", fileNetwork().streamKeepAliveMs);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : STREAM_KEEPALIVE_DEFAULT_MS;
}

const PREFLIGHT_HOLD_GRACE_DEFAULT_MS = 30_000;

/** BILI_PREFLIGHT_HOLD_MS > network.preflightHoldMs > 30000. */
export function preflightHoldGraceMs(): number {
    const v = tNumLoose("BILI_PREFLIGHT_HOLD_MS", fileNetwork().preflightHoldMs);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : PREFLIGHT_HOLD_GRACE_DEFAULT_MS;
}

/** BILI_PROXY_KEEPALIVE_MAX_MS > network.proxyKeepAliveMaxMs > 55000 (0 = one-shot connections). */
export function proxyKeepAliveMaxMs(): number {
    const v = tNum("BILI_PROXY_KEEPALIVE_MAX_MS", fileNetwork().proxyKeepAliveMaxMs);
    return Number.isFinite(v) && v < 0 ? PROXY_KEEPALIVE_MAX_MS
        : v === 0 ? 0
            : Number.isFinite(v) && v > 0 ? Math.floor(v) : PROXY_KEEPALIVE_MAX_MS;
}

const POST_RESPONSE_LINGER_MS_DEFAULT = 5_000;

/** BILI_POST_RESPONSE_LINGER_MS > network.postResponseLingerMs > 5000 (#1982
 *  post-response close linger budget; mirrors nginx lingering_time). Env tier
 *  preserves the historical parseInt parsing byte-exact: set (even empty/
 *  garbage) wins and non-numeric or non-positive values fall back to the
 *  default without consulting the file tier. */
export function postResponseLingerMs(): number {
    const v = tInt("BILI_POST_RESPONSE_LINGER_MS", fileNetwork().postResponseLingerMs);
    return Number.isFinite(v) && v > 0 ? v : POST_RESPONSE_LINGER_MS_DEFAULT;
}

/** BILI_ALLOW_PRIVATE_HTTP_PROVIDERS > network.allowPrivateHttpProviders > false
 *  (#2984 opt-in plain-HTTP trust for private-network providers; positive
 *  judgment mirrors persistZstdEnabled — only "1"/"true" enable). */
export function allowPrivateHttpProviders(): boolean {
    const envRaw = process.env.BILI_ALLOW_PRIVATE_HTTP_PROVIDERS;
    if (envRaw !== undefined) return envRaw === "1" || envRaw === "true";
    return fileNetwork().allowPrivateHttpProviders === true;
}

const MITM_HANDSHAKE_TIMEOUT_MS_DEFAULT = 10_000;

/** BILI_MITM_HANDSHAKE_TIMEOUT_MS > mitm.handshakeTimeoutMs > 10000. */
export function mitmHandshakeTimeoutMs(): number {
    const v = tInt("BILI_MITM_HANDSHAKE_TIMEOUT_MS", loadConfigFile().mitm?.handshakeTimeoutMs);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : MITM_HANDSHAKE_TIMEOUT_MS_DEFAULT;
}

// --- request-body byte budgets (#3128) ---

const DEFAULT_LIMITS_RECEIVE_BYTES = 5 * 1024 * 1024 * 1024;
const DEFAULT_LIMITS_DECODED_BYTES = 10 * 1024 * 1024 * 1024;
const DEFAULT_LIMITS_OUTBOUND_BYTES = 5 * 1024 * 1024 * 1024;
// #5794 → #7426: disabled by default (0 = no ingest cap, all lanes). The original
// 32 MiB cost band was a proxy for "beyond every model window", but on the re-send
// lanes (opencode/dsh re-send the ENTIRE raw ledger every turn and bili folds it)
// the RAW inbound byte count says nothing about the real (folded) context — it 413'd
// a 33.5 MB opencode turn whose folded context was tiny. So the band is OFF for all
// lanes by default (#7426, user decision). Set BILI_INGEST_BODY_BYTES /
// network.ingestBodyBytes to re-enable the #5794 cost band if a specific deployment
// hits the pre-fold parse CPU (51.2 MiB incident: 5.5–7.2 s/round, 54.6% CPU,
// 747 s event-loop FATAL).
const DEFAULT_INGEST_BODY_BYTES = 0;

/** BILI_RECEIVE_BODY_BYTES > network.receiveBodyBytes > 5 GiB. Max inbound wire bytes
 *  read into memory per request. #3128: these were hardcoded 100 MiB constants; the
 *  HTTP path now resolves them here with a 5 GiB default so multi-gigabyte single
 *  requests are accepted instead of reset. They bound SINGLE-REQUEST in-RAM buffering
 *  (~2x peak while a body is read+decoded); cross-turn history lives in SQLite and is
 *  unaffected. The Responses WebSocket lanes resolve the same budget for their wire
 *  frames, reconstructed-body admission, upstream guards and checkpoint accounting
 *  (#4804: they previously kept a fixed 100 MiB surface). */
export function limitsReceiveBytes(): number {
    const v = tInt("BILI_RECEIVE_BODY_BYTES", loadConfigFile().network?.receiveBodyBytes);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_LIMITS_RECEIVE_BYTES;
}

/** BILI_DECODED_BODY_BYTES > network.decodedBodyBytes > 10 GiB. Max DECODED bytes after
 *  content-encoding expansion (2x the receive default, mirroring the legacy decode cap). */
export function limitsDecodedBytes(): number {
    const v = tInt("BILI_DECODED_BODY_BYTES", loadConfigFile().network?.decodedBodyBytes);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_LIMITS_DECODED_BYTES;
}

/** BILI_OUTBOUND_BODY_BYTES > network.outboundBodyBytes > 5 GiB. Max rebuilt bytes forwarded upstream. */
export function limitsOutboundBytes(): number {
    const v = tInt("BILI_OUTBOUND_BODY_BYTES", loadConfigFile().network?.outboundBodyBytes);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : DEFAULT_LIMITS_OUTBOUND_BYTES;
}

/** BILI_INGEST_BODY_BYTES > network.ingestBodyBytes > 0 (disabled). Cost band for
 *  the JSON.parse + normalization sweep AFTER decode (#5794). DISABLED by default for
 *  all lanes (#7426): on the re-send lanes (opencode/dsh) the raw inbound byte count is
 *  not a valid "beyond model window" proxy — it 413'd a 33.5 MB opencode turn whose
 *  folded context was tiny. Set BILI_INGEST_BODY_BYTES to re-enable the #5794 cost band
 *  (any parseable body over 32 MiB is ≥ ~8M tokens, beyond every real model window).
 *  0 = no ingest cap (parse-everything). */
export function limitsIngestBytes(): number {
    const v = tInt("BILI_INGEST_BODY_BYTES", loadConfigFile().network?.ingestBodyBytes);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : DEFAULT_INGEST_BODY_BYTES;
}

// #5000 item 2: per-upstream hard cap on the messages[] array length — a wire
// constraint no byte/token estimate expresses (the 26,903-message #5000 session
// cleared every size gate and died at the upstream). Per-UPSTREAM on purpose:
// there is no universal value, so the default is 0 = disabled; operators set
// BILI_MAX_MESSAGES / network.maxMessages to their upstream's known limit and
// over-limit bodies get an actionable 413 (restart / rewind) instead of a
// guaranteed upstream 400. Count only — it never folds.
export function limitsMaxMessages(): number {
    const v = tInt("BILI_MAX_MESSAGES", loadConfigFile().network?.maxMessages);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

// --- Wave 4.7 cross-border upstream request body gzip compression ---

type UpstreamGzipMode = "auto" | "on" | "off";

/** Minimum uncompressed JSON request size (16 KiB) before gzip is applied. */
export const UPSTREAM_GZIP_MIN_BYTES = 16 * 1024;
/** Negative-cache TTL (30 min) after an origin rejects Content-Encoding: gzip. */
export const UPSTREAM_GZIP_NEGATIVE_TTL_MS = 30 * 60 * 1000;

function fileNetworkExtra(): Record<string, unknown> {
    return fileNetwork() as Record<string, unknown>;
}

/** BILI_UPSTREAM_GZIP > network.upstreamGzip > "auto".
 *  - "auto" (default): compress large JSON request bodies sent to remote/public
 *    upstreams (skips loopback & private LAN hosts so local mocks/relays keep
 *    zero overhead) with transparent 400/415/501 fallback + negative cache.
 *  - "on" / "1" / "true": force gzip eligibility on all HTTP(S) origins
 *    (including loopback tunnels), still subject to threshold & negative cache.
 *  - "off" / "0" / "false": disable outbound request-body gzip completely. */
export function upstreamGzipMode(): UpstreamGzipMode {
    const envRaw = process.env.BILI_UPSTREAM_GZIP;
    if (envRaw !== undefined && envRaw.trim() !== "") {
        const norm = envRaw.trim().toLowerCase();
        if (norm === "0" || norm === "false" || norm === "off") return "off";
        if (norm === "1" || norm === "true" || norm === "on" || norm === "force" || norm === "always") return "on";
        return "auto";
    }
    const fileVal = fileNetworkExtra().upstreamGzip;
    if (fileVal === false) return "off";
    if (fileVal === true) return "on";
    if (typeof fileVal === "string") {
        const norm = fileVal.trim().toLowerCase();
        if (norm === "0" || norm === "false" || norm === "off") return "off";
        if (norm === "1" || norm === "true" || norm === "on" || norm === "force" || norm === "always") return "on";
    }
    return "auto";
}

/** BILI_UPSTREAM_GZIP_MIN_BYTES > network.upstreamGzipMinBytes > 16384 (16 KiB). */
export function upstreamGzipMinBytes(): number {
    const v = tIntLoose("BILI_UPSTREAM_GZIP_MIN_BYTES", fileNetworkExtra().upstreamGzipMinBytes);
    return Number.isInteger(v) && v > 0 ? v : UPSTREAM_GZIP_MIN_BYTES;
}

/** BILI_UPSTREAM_GZIP_NEGATIVE_TTL_MS > network.upstreamGzipNegativeTtlMs > 1800000 (30m). */
export function upstreamGzipNegativeTtlMs(): number {
    const v = tNumLoose("BILI_UPSTREAM_GZIP_NEGATIVE_TTL_MS", fileNetworkExtra().upstreamGzipNegativeTtlMs);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : UPSTREAM_GZIP_NEGATIVE_TTL_MS;
}
