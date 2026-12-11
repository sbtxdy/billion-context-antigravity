// #2030: canonical home for runtime knobs. Every knob resolves
// env var > config file > default:
//  - the ENV tier is byte-exact with the historical parsing (deployments and
//    test seams set these live after import and rely on the quirks);
//  - the FILE tier reads the JSON config file (strict typed values);
//  - defaults are unchanged from pre-#2030 behavior.
//
// Development standard (AGENTS.md "Environment Variable Discipline"): a new
// knob MUST land here with a config-file key by default. A knob may be
// env-only only when it falls into a documented necessity category — secret,
// per-process channel between bili components, third-party convention,
// bootstrap variable, or host-side posture read in a foreign process — and
// the read site must say so in a comment.
//
// Resolution happens on every call: the ENV tier is read live (deployments and
// test seams set these after import), while the FILE tier goes through
// loadConfigFile()'s content-keyed parse cache (#2078 — the old
// deliberately-uncached readFileSync+JSON.parse per call cost ~5-10 parses per
// request). The raw file text is the invalidation key, so any rewrite is
// visible on the next call — hot-reload (web-UI Apply) and file-mutating test
// seams keep working unchanged.

import { loadConfigFile } from "./config/file.js";
import { staggerKnobMs, tInt, tIntLoose, tNumLoose } from "./knobs/network.js";

export {
    PROXY_KEEPALIVE_MAX_MS,
    REPLAY_BASE_DELAY_MS,
    REPLAY_MAX_ATTEMPTS,
    UPSTREAM_TIMEOUT_MS,
    allowPrivateHttpProviders,
    clientErrorBackstopMs,
    exposureLogIntervalMs,
    keepAliveTimeoutMs,
    limitsDecodedBytes,
    limitsIngestBytes,
    limitsMaxMessages,
    limitsOutboundBytes,
    limitsReceiveBytes,
    maxShrinkPerCompress,
    mitmHandshakeTimeoutMs,
    postResponseLingerMs,
    preflightEmergencyDigestEnabled,
    preflightHoldGraceMs,
    proxyKeepAliveMaxMs,
    replayBaseDelayMs,
    replayMaxAttempts,
    requestWatchdogBudgetMs,
    streamKeepAliveMs,
    throttle429BaseDelayMs,
    throttle429Enabled,
    throttle429MaxConsecutive,
    throttle429MaxDelayMs,
    throttle429Scope,
    upstreamCaFile,
    upstreamFirstByteMs,
    upstreamTimeoutMs,
} from "./knobs/network.js";

export type { StorageMode } from "./knobs/storage-diag.js";
export {
    bodyDumpEnabled,
    countTokensPassthrough,
    dump4xxEnabled,
    dump4xxMaxBytes,
    dumpGcMaxAgeMs,
    dumpGcMaxTotalBytes,
    dumpReqAllowed,
    effectiveJsonWriterOff,
    fileStorageArchiveAfterDays,
    fileStorageJsonWriter,
    fileStorageUnified,
    fileStorageWalJournalSizeLimit,
    foldReconcileDebugEnabled,
    forceTextProtocol,
    imageBillingEnv,
    imageTokenCapEnv,
    invariantJudgeEnabled,
    jsonWriterOffRequested,
    keepResponseId,
    launchTokenEnv,
    launcherLaneEnv,
    launcherModelMaxOutputsRaw,
    launcherModelWindowsRaw,
    logRetentionPolicy,
    noCacheControl,
    noCompressPrompt,
    noInjectTool,
    parentWatchPidEnv,
    rawDumpDir,
    registryProxyEnv,
    renderNone,
    resolveArchiveAfterDays,
    resolveJsonWriterChoice,
    resolveStorageMode,
    resolveStorageWalJournalSizeLimit,
    retiredStreamStallEnv,
    spawnFingerprintEnv,
    startupEnvKnobSummary,
    strictPortEnv,
    unifiedSelectionIsSqlite,
    upgradeReplacementEnv,
} from "./knobs/storage-diag.js";

// --- session persistence (was BILI_PERSIST_* env-only) ---

function filePersist() {
    return loadConfigFile().persist ?? {};
}

/** BILI_PERSIST > persist.enabled > true (any non-"0"/non-"false" env value means ON). */
export function persistEnabled(): boolean {
    const envRaw = process.env.BILI_PERSIST;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    return filePersist().enabled !== false;
}

// --- pi/omp plugin tool guardrails (#3066, #3331) — read in the pi/omp host
// process, so the env tier is what the launcher forwards; the FILE tier reads
// the same state dir's config the proxy reads. ---

/** BILI_GUARDRAIL_BASH_TIMEOUT > guardrails.bashTimeout > 60 (#3066 owner
 *  intent, re-affirmed in #3366: an unsupervised bash call could hang a pi
 *  session for a whole day — the host schema provides no default, so the
 *  proxy injects one). Positive N = inject N seconds as the bash `timeout`
 *  when the model omits it; 0 (or negative) disables injection for hosts
 *  that want pi-native behavior. */
export function guardrailBashTimeout(): number | undefined {
    const n = tNumLoose("BILI_GUARDRAIL_BASH_TIMEOUT", loadConfigFile().guardrails?.bashTimeout);
    if (!Number.isFinite(n)) return 60;
    return n > 0 ? Math.floor(n) : undefined; // 0 or negative = no injection
}

/** BILI_GUARDRAIL_MAX_OUTPUT_BYTES > guardrails.maxOutputBytes > 50000 (50KB). 0 disables the cap. */
export function guardrailMaxOutputBytes(): number | undefined {
    const n = tNumLoose("BILI_GUARDRAIL_MAX_OUTPUT_BYTES", loadConfigFile().guardrails?.maxOutputBytes);
    if (!Number.isFinite(n)) return 50_000;
    return n > 0 ? Math.floor(n) : undefined; // 0 or negative = no cap
}

/** BILI_GUARDRAIL_REPETITION (truthy/disabled) > guardrails.repetition > true
 *  (identical-call loop-breaker, warn 3 / abort 5). Object form is file-only.
 *  #5505: object shape { enabled?, warn?, abort?, recovery? }. */
export function guardrailRepetition(): boolean | { enabled?: boolean; warn?: number; abort?: number; recovery?: boolean } {
    const envRaw = process.env.BILI_GUARDRAIL_REPETITION;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    const val = loadConfigFile().guardrails?.repetition;
    // undefined → default on; boolean/object forms pass through untouched,
    // so a file `repetition: false` still disables the guard (#5505 review).
    return val === undefined ? true : val;
}

/** #3260 text-run breaker default: parity with pi's findDegenerateRuns minRun
 *  (200) — single exported source so runaway-guard.ts and the docs never
 *  drift apart. */
export const DEFAULT_TEXT_RUN_THRESHOLD = 200;

/** BILI_GUARDRAIL_TEXT_RUN_THRESHOLD > guardrails.textRunThreshold > 200
 *  (#3406 item 1, from the #3331 review: the output-side single-codepoint
 *  repetition breaker had no escape hatch — legit long same-char output (code
 *  comment separators, ASCII rules) got cut mid-stream, and the
 *  thinking/reasoning channels sit inside the lane too). Positive N = trip at
 *  N consecutive identical codepoints in decoded model text; 0 (or negative)
 *  disables the lane. Unlike the three guardrail knobs above this one is read
 *  in the PROXY process (the stream guard), not the pi/omp host. */
export function guardrailTextRunThreshold(): number {
    const n = tNumLoose("BILI_GUARDRAIL_TEXT_RUN_THRESHOLD", loadConfigFile().guardrails?.textRunThreshold);
    if (!Number.isFinite(n)) return DEFAULT_TEXT_RUN_THRESHOLD;
    return n > 0 ? Math.floor(n) : 0; // 0 or negative = lane off
}


/** BILI_PERSIST_DEBOUNCE_MS > persist.debounceMs > 500. */
export function persistDebounceMs(): number {
    const v = tInt("BILI_PERSIST_DEBOUNCE_MS", filePersist().debounceMs);
    return Number.isFinite(v) && v >= 0 ? v : 500;
}

/** BILI_PERSIST_MAX_DELAY_MS > persist.maxDelayMs > 5000 (#6058: under sustained
 *  traffic the max-delay cap — not the debounce window — sets the session-order /
 *  prefix-affinity snapshot rewrite rate; both writers had it hardcoded at 5s). */
export function persistMaxDelayMs(): number {
    const v = tInt("BILI_PERSIST_MAX_DELAY_MS", filePersist().maxDelayMs);
    return Number.isFinite(v) && v >= 0 ? v : 5_000;
}

/** BILI_PERSIST_TAIL_TOKENS > persist.tailTokens > 16384 (0 disables message persistence). */
export function persistTailTokens(): number {
    const v = tInt("BILI_PERSIST_TAIL_TOKENS", filePersist().tailTokens);
    return Number.isFinite(v) && v >= 0 ? v : 16_384;
}


// --- session pool & GC (was BILI_MAX_SESSIONS / BILI_SESSION_GC* env-only) ---

/** BILI_MAX_SESSIONS > sessions.max > 256. */
export function maxSessions(): number {
    const envRaw = process.env.BILI_MAX_SESSIONS;
    const v = envRaw !== undefined
        ? Number.parseInt(envRaw, 10)
        : (() => {
            const f = loadConfigFile().sessions?.max;
            return typeof f === "number" && Number.isFinite(f) ? f : NaN;
        })();
    return Math.max(1, v || 256);
}

/** BILI_SESSION_WARM_MAX > sessions.warmMax > 0 (#2803 bounded startup, #3050 R3 ②-0:
 *  how many most-recently-saved sessions boot hydrates before listening; 0 warms none.
 *  Default 0 — measured -151 MB RSS at boot with no traffic-facing cost: an un-warmed
 *  session pays one on-demand load (file read or unified lookup) on first touch
 *  instead. Set 8 to restore the #2803 eager warm set.) */
export function sessionWarmMax(): number {
    const v = tInt("BILI_SESSION_WARM_MAX", loadConfigFile().sessions?.warmMax);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

/** BILI_SESSION_WARM_MAX_BYTES > sessions.warmMaxBytes > 64 MiB (#2803 decoded-byte
 *  budget for the boot warm set; a single file over the budget is never warmed). */
export function sessionWarmMaxBytes(): number {
    const v = tInt("BILI_SESSION_WARM_MAX_BYTES", loadConfigFile().sessions?.warmMaxBytes);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 64 * 1024 * 1024;
}

/** BILI_SESSION_RESIDENT_MAX_BYTES > sessions.residentMaxBytes > 4 GiB (#2803 soft
 *  target for estimated resident session bytes; active/in-flight state stays pinned.
 *  #5779 raised the default from 512 MiB: single sessions routinely exceed half a
 *  GiB and ping-ponged against the old budget forever — evicted every inter-request
 *  gap, cold-loaded on every request, which under memory pressure OOM'd the decode
 *  and manufactured the .corrupt-* disk-fill loop.) */
export function sessionResidentMaxBytes(): number {
    const v = tInt("BILI_SESSION_RESIDENT_MAX_BYTES", loadConfigFile().sessions?.residentMaxBytes);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 4 * 1024 * 1024 * 1024;
}

/** BILI_SESSION_RESIDENT_HARD_MAX_BYTES > sessions.hardMaxBytes > pool soft cap
 *  (#4788 D1-A): per-session HARD byte cap on estimated resident weight. Unlike
 *  the pool soft cap (which evicts OTHER cold sessions and exempts the only
 *  active one — structural blind spot #4788), this bounds ONE session and
 *  triggers the between-turns field drops even for an exempt/only-active
 *  session. `0` disables the cap check entirely. */
export function sessionResidentHardMaxBytes(): number {
    const v = tInt("BILI_SESSION_RESIDENT_HARD_MAX_BYTES", loadConfigFile().sessions?.hardMaxBytes);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : sessionResidentMaxBytes();
}

/** BILI_SESSION_CONTENT_STORE_PIN (1/true): keep each session's CCR content
 *  store ({byRef}/{byHash} originals) RESIDENT in memory instead of folding
 *  it away after its save lands (#4788 phase 2, discussion #3916-E; the
 *  store re-materializes on first touch from the unified ccr mirror or the
 *  .content-store.json sidecar — payload-first write order, #2674). Unset,
 *  0/false or any other value = fold (the default). */
export function contentStorePinned(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = env.BILI_SESSION_CONTENT_STORE_PIN?.trim().toLowerCase();
    return raw === "1" || raw === "true";
}

interface GcSettings {
    enabled: boolean;
    maxAgeMs: number;
    /** Optional longer age threshold for idle sessions that carry compression blocks.
     *  `null` preserves the legacy rule (compressed sessions are never auto-GC'd). */
    maxAgeWithBlocksMs: number | null;
    maxTokens: number;
    intervalMs: number;
}

const GC_DAY_MS = 86_400_000;

/** BILI_SESSION_GC{,_MAX_AGE_DAYS,_MAX_AGE_DAYS_WITH_BLOCKS,_MAX_TOKENS,_INTERVAL_MS} > sessions.gc.* > off/7d/off/1M/1h. */
export function gcSettings(): GcSettings {
    const gc = loadConfigFile().sessions?.gc ?? {};
    const envRaw = process.env.BILI_SESSION_GC;
    const enabled = envRaw !== undefined
        ? ["1", "true", "on"].includes(envRaw.toLowerCase())
        : gc.enabled === true;
    const ageDays = tIntLoose("BILI_SESSION_GC_MAX_AGE_DAYS", gc.maxAgeDays);
    const ageWithBlocksDays = tIntLoose("BILI_SESSION_GC_MAX_AGE_DAYS_WITH_BLOCKS", gc.maxAgeDaysWithBlocks);
    const maxTokens = tIntLoose("BILI_SESSION_GC_MAX_TOKENS", gc.maxTokens);
    const intervalMs = tIntLoose("BILI_SESSION_GC_INTERVAL_MS", gc.intervalMs);
    return {
        enabled,
        maxAgeMs: (Number.isFinite(ageDays) && ageDays > 0 ? Math.floor(ageDays) : 7) * GC_DAY_MS,
        maxAgeWithBlocksMs: Number.isFinite(ageWithBlocksDays) && Math.floor(ageWithBlocksDays) >= 1
            ? Math.floor(ageWithBlocksDays) * GC_DAY_MS
            : null,
        maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 1_000_000,
        intervalMs: Number.isFinite(intervalMs) && intervalMs > 0 ? Math.floor(intervalMs) : 3_600_000,
    };
}

// --- updater (was BILI_UPDATE_REGISTRY / BILI_UPDATE_CHECK_INTERVAL_MS env-only) ---

/** BILI_UPDATE_REGISTRY > update.registry > undefined (caller applies normalizeRegistryBase). */
export function updateRegistryBase(): string | undefined {
    const envRaw = process.env.BILI_UPDATE_REGISTRY;
    if (envRaw !== undefined && envRaw.trim().length > 0) return envRaw.trim();
    const f = loadConfigFile().update?.registry;
    return typeof f === "string" && f.trim().length > 0 ? f.trim() : undefined;
}

/** BILI_UPDATE_CHECK_INTERVAL_MS > update.checkIntervalMs > 180000. */
export function updateCheckIntervalMs(): number {
    const v = tNumLoose("BILI_UPDATE_CHECK_INTERVAL_MS", loadConfigFile().update?.checkIntervalMs);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 3 * 60 * 1000;
}

/** BILI_UPDATE_STAGGER_MIN_MS > update.staggerMinDelayMs > undefined. The
 *  undefined result means "not set locally": the caller composes with the
 *  remote policy's default window and then the built-in 15-min floor (#3619).
 *  0 is valid: it disables the delay for this machine (legacy immediate).
 *  The env var is raw ms (programmatic); the config-file value additionally
 *  accepts human-readable durations like "15m" / "1d12h" (#3619). */
export function updateStaggerMinDelayMs(): number | undefined {
    const v = staggerKnobMs("BILI_UPDATE_STAGGER_MIN_MS", loadConfigFile().update?.staggerMinDelayMs);
    return Number.isInteger(v) && v >= 0 ? Math.floor(v) : undefined;
}

/** BILI_UPDATE_STAGGER_MAX_MS > update.staggerMaxDelayMs > undefined (built-in 48 h).
 *  0 is valid: together with min 0 it restores legacy immediate upgrades.
 *  Same string-duration support as the min knob above. */
export function updateStaggerMaxDelayMs(): number | undefined {
    const v = staggerKnobMs("BILI_UPDATE_STAGGER_MAX_MS", loadConfigFile().update?.staggerMaxDelayMs);
    return Number.isInteger(v) && v >= 0 ? Math.floor(v) : undefined;
}

// --- CCR / codex / misc host-adjacent knobs ---

/** BILI_PUBLIC_SNAPSHOT_CAP_BYTES > plugin.snapshotCapBytes > 100 MiB (#2017
 *  D-B). Caps the raw wire-history snapshot retained per plugin session for
 *  the public fork API; beyond it the session fails closed (409) instead of
 *  retaining an unbounded raw copy. Default raised from 16 MiB on 2026-10-08
 *  (owner sign-off in the #2383 thread, tracked as #2394 G3): a ~20MB+
 *  serialized session — e.g. a multi-million-token dsh fork replay — must
 *  stay forkable out of the box. `0` disables retention entirely. Env tier
 *  preserves the original plugin.ts parsing byte-exact: set (even empty/garbage
 *  → Number() semantics) wins; NaN/negative falls back to the default. */
export function publicSnapshotCapBytes(): number {
    const raw = process.env.BILI_PUBLIC_SNAPSHOT_CAP_BYTES;
    const v = raw !== undefined
        ? Number(raw)
        : (() => {
            const f = loadConfigFile().plugin?.snapshotCapBytes;
            return typeof f === "number" && Number.isFinite(f) ? f : NaN;
        })();
    return Number.isFinite(v) && v >= 0 ? v : 104_857_600;
}

/** BILI_CCR_RETRIEVAL_TTL_MS > ccrRetrievalTtlMs > 600000. */
export function ccrRetrievalTtlMs(): number {
    const envRaw = process.env.BILI_CCR_RETRIEVAL_TTL_MS;
    const v = envRaw === undefined || envRaw === ""
        ? (() => {
            const f = loadConfigFile().ccrRetrievalTtlMs;
            return typeof f === "number" ? f : NaN;
        })()
        : Number(envRaw);
    return Number.isFinite(v) && v >= 0 ? v : 10 * 60 * 1000;
}

type CodexCompactMode = "intercept" | "pass";

/** BILI_CODEX_COMPACT > codexCompact > "intercept". Read per-request so the kill-switch flips without a restart. */
export function codexCompactMode(): CodexCompactMode {
    const envRaw = process.env.BILI_CODEX_COMPACT;
    if (envRaw !== undefined) return envRaw.trim().toLowerCase() === "pass" ? "pass" : "intercept";
    return loadConfigFile().codexCompact === "pass" ? "pass" : "intercept";
}

type PluginBypassOverride = "auto" | "on" | "off";

/** BILI_PLUGIN_BYPASS — operator override of the x-bili-plugin-bypass
 *  passthrough decision (#6220). Three-state, read per-request (flips live,
 *  no restart):
 *    unset / "auto"    → current behavior: the inbound header decides per request
 *    "1"/"on"/"true"   → force bypass: every inbound request is forwarded verbatim
 *    "0"/"off"/"false" → never bypass: ignore any inbound x-bili-plugin-bypass header
 *    unrecognized value → "auto" (current behavior)
 *  Env-only per the owner-approved design in #6220: the header is a wire
 *  contract stamped by hosts; the override is a per-process operator
 *  posture, not a per-route config field. */
export function pluginBypassOverride(): PluginBypassOverride {
    const raw = process.env.BILI_PLUGIN_BYPASS?.trim().toLowerCase();
    if (raw === "1" || raw === "on" || raw === "true") return "on";
    if (raw === "0" || raw === "off" || raw === "false") return "off";
    return "auto";
}

/** BILI_DECOMPRESS_TMP_CAP > decompressTmpCap > 50. */
export function decompressTmpCap(): number {
    const v = tIntLoose("BILI_DECOMPRESS_TMP_CAP", loadConfigFile().decompressTmpCap);
    return Number.isFinite(v) && v > 0 ? v : 50;
}

// --- session-metadata retention caps (compress block) ---
// These bound engine state that is rewritten as one metadata blob per save;
// all three are resolved once at import (the callers are module-level
// constants), so a config-file edit takes effect on the next start.

/** BILI_CACHE_LEDGER_LINES_MAX > compress.cacheLedgerLinesMax > 0 (unlimited).
 *  Bounds the cache-ledger `lines` window kept inside session.metadata;
 *  0 disables the cap. */
export function cacheLedgerLinesMax(): number {
    const v = tNumLoose("BILI_CACHE_LEDGER_LINES_MAX", loadConfigFile().compress?.cacheLedgerLinesMax);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
}

/** BILI_FOLD_MAX_ORDER > compress.foldMaxOrder > 32768 (floor 1024). Cap on
 *  the persisted fold alignment backbone (foldAnchorOrder/foldPositions). */
export function foldMaxOrder(): number {
    const v = tNumLoose("BILI_FOLD_MAX_ORDER", loadConfigFile().compress?.foldMaxOrder);
    return Number.isFinite(v) ? Math.max(1024, Math.floor(v)) : 32768;
}

/** BILI_FOLD_FAST_RESEND_DELTA > compress.foldFastResendDelta > 512. Longest
 *  appended tail (wire messages) still treated as a clean resend. */
export function foldFastResendDelta(): number {
    const v = tNumLoose("BILI_FOLD_FAST_RESEND_DELTA", loadConfigFile().compress?.foldFastResendDelta);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 512;
}

// --- image rescale (#3400) ---

/** Default longest-edge target of the egress rescale pass (single source of
 *  truth; BILI_IMAGE_RESCALE_MAX_DIM overrides). */
const IMAGE_RESCALE_DEFAULT_MAX_DIM = 1600;

/** BILI_IMAGE_RESCALE > imageRescale > true. The egress image-rescale pass is
 *  ON by default (owner decision, #3400): big images are sent downscaled and
 *  the original stays in local session storage. "0"/"false" disables it
 *  (every image passes through untouched). Read per request so the switch
 *  flips without a restart. */
export function imageRescaleEnabled(): boolean {
    const envRaw = process.env.BILI_IMAGE_RESCALE;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false");
    return loadConfigFile().imageRescale !== false;
}

/** BILI_IMAGE_RESCALE_MAX_DIM > IMAGE_RESCALE_DEFAULT_MAX_DIM. Longest-edge
 *  target of the rescale pass (fit-inside, never upscale). Env-only by design
 *  (#3400 spec): the config file carries just the on/off key. Floor 128 keeps
 *  a typo'd 0/16 from degenerating every image to an icon. */
export function imageRescaleMaxDim(): number {
    const v = tIntLoose("BILI_IMAGE_RESCALE_MAX_DIM", undefined);
    return Number.isInteger(v) && v >= 128 ? v : IMAGE_RESCALE_DEFAULT_MAX_DIM;
}
