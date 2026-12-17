import path from "node:path";
import { stateDir } from "../paths.js";
import { loadConfigFile } from "../config/file.js";
import { WAL_JOURNAL_SIZE_LIMIT } from "../storage/schema.js";
import { LOG_RETENTION_BUDGET_BYTES, LOG_RETENTION_TARGET_MS } from "../log-retention.js";
import { SPAWN_FINGERPRINT_ENV } from "../instance.js";
import { UPGRADE_REPLACEMENT_ENV } from "../listen-policy.js";

// --- diagnostics & debug surface (was ACP_DUMP_*/BILI_DUMP_*/ACP_RENDER_NONE etc.) ---

function fileDiag() {
    return loadConfigFile().diagnostics ?? {};
}

/** ACP_DUMP_BODY > diagnostics.dumpBody > false (conversation bodies leak to disk, #276). */
export function bodyDumpEnabled(): boolean {
    const envRaw = process.env.ACP_DUMP_BODY;
    if (envRaw !== undefined) return envRaw === "1";
    return fileDiag().dumpBody === true;
}

/** ACP_DUMP_REQ > diagnostics.dumpReq > true (request-side dumps ride along with body dumps). */
export function dumpReqAllowed(): boolean {
    const envRaw = process.env.ACP_DUMP_REQ;
    if (envRaw !== undefined) return envRaw !== "0";
    return fileDiag().dumpReq !== false;
}

/** ACP_RAW_DUMP_DIR > diagnostics.rawDumpDir > <state>/raw. */
export function rawDumpDir(): string {
    const envRaw = process.env.ACP_RAW_DUMP_DIR;
    if (envRaw) return envRaw;
    const f = fileDiag().rawDumpDir;
    if (typeof f === "string" && f.trim().length > 0) return f;
    return path.join(stateDir(), "raw");
}

/** BILI_DUMP_4XX > diagnostics.dump4xx > false. */
export function dump4xxEnabled(): boolean {
    const envRaw = process.env.BILI_DUMP_4XX;
    if (envRaw !== undefined) return envRaw === "1";
    return fileDiag().dump4xx === true;
}

/** BILI_DUMP_4XX_MAX_BYTES > diagnostics.dump4xxMaxBytes > 2 MiB (floor 1 KiB). */
export function dump4xxMaxBytes(): number {
    const envRaw = process.env.BILI_DUMP_4XX_MAX_BYTES;
    if (envRaw !== undefined) return Math.max(1024, Number(envRaw) || 2 * 1024 * 1024);
    const f = fileDiag().dump4xxMaxBytes;
    const n = typeof f === "number" && Number.isFinite(f) && f > 0 ? f : NaN;
    return Math.max(1024, n || 2 * 1024 * 1024);
}

/** BILI_LOG_RETENTION_HOURS > diagnostics.logRetentionHours > 48. How much
 *  wall-clock history the private log keeps before the byte budget trims it.
 *  Floor 1 h. A SET env var owns the switch even when its content is illegal
 *  (process-level convention, #2030): an unparsable value falls back to the
 *  DEFAULT, never to the file layer, so the file key cannot silently shadow it. */
function logRetentionTargetMs(): number {
    const envRaw = process.env.BILI_LOG_RETENTION_HOURS;
    const f = fileDiag().logRetentionHours;
    const fromFile = typeof f === "number" && Number.isFinite(f) && f > 0 ? f : LOG_RETENTION_TARGET_MS / 3_600_000;
    const hours = envRaw !== undefined
        ? (Number.isFinite(Number(envRaw)) && Number(envRaw) > 0 ? Number(envRaw) : LOG_RETENTION_TARGET_MS / 3_600_000)
        : fromFile;
    return Math.max(1, hours) * 3_600_000;
}

/** BILI_LOG_BUDGET_BYTES > diagnostics.logBudgetBytes > 256 MiB. HARD cap on
 *  bytes across the active log + every sealed generation — the budget wins over
 *  the target window. Floor 1 MiB so a typo cannot degenerate the log to nothing.
 *  Same set-env-owns-the-switch rule as the target above. */
function logRetentionBudgetBytes(): number {
    const envRaw = process.env.BILI_LOG_BUDGET_BYTES;
    const f = fileDiag().logBudgetBytes;
    const fromFile = typeof f === "number" && Number.isFinite(f) && f > 0 ? f : LOG_RETENTION_BUDGET_BYTES;
    const bytes = envRaw !== undefined
        ? (Number.isFinite(Number(envRaw)) && Number(envRaw) > 0 ? Number(envRaw) : LOG_RETENTION_BUDGET_BYTES)
        : fromFile;
    return Math.max(1 << 20, bytes);
}

/** The resolved retention policy snapshot the logger installs at startup. */
export function logRetentionPolicy(): { targetMs: number; budgetBytes: number } {
    return { targetMs: logRetentionTargetMs(), budgetBytes: logRetentionBudgetBytes() };
}

/** BILI_DUMP_MAX_TOTAL_BYTES > diagnostics.maxTotalBytes > off (null). Total-size cap
 *  for debug dump dirs (#2412); floor 1 MiB; 0/negative/non-numeric = off. */
export function dumpGcMaxTotalBytes(): number | null {
    const envRaw = process.env.BILI_DUMP_MAX_TOTAL_BYTES;
    if (envRaw !== undefined) {
        const v = Number(envRaw);
        return Number.isFinite(v) && v > 0 ? Math.max(1 << 20, v) : null;
    }
    const f = fileDiag().maxTotalBytes;
    if (typeof f === "number" && Number.isFinite(f) && f > 0) return Math.max(1 << 20, f);
    return null;
}

/** BILI_DUMP_MAX_AGE_DAYS > diagnostics.maxAgeDays > 3 days. Age cap for debug dump
 *  dirs (#2412; default-on 3-day retention per owner ruling 2026-12-04 — active body
 *  capture measured at ~63 GB/day can fill a disk in days, and write-only dirs have no
 *  other rotation); floor 1 h; explicit 0/negative/non-numeric in EITHER tier = off. */
export function dumpGcMaxAgeMs(): number | null {
    const envRaw = process.env.BILI_DUMP_MAX_AGE_DAYS;
    if (envRaw !== undefined) {
        const d = Number(envRaw);
        return Number.isFinite(d) && d > 0 ? Math.max(1 / 24, d) * 86_400_000 : null;
    }
    const f = fileDiag().maxAgeDays;
    if (typeof f === "number" && Number.isFinite(f)) {
        // Explicit 0/negative in the file tier = deliberate off (same contract as the env tier).
        return f > 0 ? Math.max(1 / 24, f) * 86_400_000 : null;
    }
    // A present-but-non-numeric file value kept the pre-#2412-default contract
    // (treated as off) instead of silently upgrading to the 3-day default.
    if (f !== undefined && f !== null) return null;
    return 3 * 86_400_000;
}

/** ACP_RENDER_NONE > diagnostics.renderNone > false (any non-empty env value enables). */
export function renderNone(): boolean {
    const envRaw = process.env.ACP_RENDER_NONE;
    if (envRaw !== undefined) return envRaw.length > 0;
    return fileDiag().renderNone === true;
}

/** BILI_INVARIANT_JUDGE > diagnostics.invariantJudge > true (#3938 decision ②).
 * The I1/I2 outbound-invariant judge runs as an L1 advisory on every request —
 * violations log at warn, clean verdicts at debug, traffic is never blocked.
 * "0"/"false" disarms (env precedence follows the boolean-off convention so an
 * operator can silence a noisy judge without a config edit). */
export function invariantJudgeEnabled(): boolean {
    const envRaw = process.env.BILI_INVARIANT_JUDGE;
    if (envRaw !== undefined) return !(envRaw === "0" || envRaw === "false" || envRaw === "off");
    const f = fileDiag().invariantJudge;
    return typeof f === "boolean" ? f : true;
}

/** ACP_NO_INJECT_TOOL > diagnostics.noInjectTool > false. */
export function noInjectTool(): boolean {
    const envRaw = process.env.ACP_NO_INJECT_TOOL;
    if (envRaw !== undefined) return envRaw.length > 0;
    return fileDiag().noInjectTool === true;
}

/** ACP_NO_COMPRESS_PROMPT > diagnostics.noCompressPrompt > false. */
export function noCompressPrompt(): boolean {
    const envRaw = process.env.ACP_NO_COMPRESS_PROMPT;
    if (envRaw !== undefined) return envRaw.length > 0;
    return fileDiag().noCompressPrompt === true;
}

/** ACP_COUNT_TOKENS_PASSTHROUGH > diagnostics.countTokensPassthrough > false. */
export function countTokensPassthrough(): boolean {
    const envRaw = process.env.ACP_COUNT_TOKENS_PASSTHROUGH;
    if (envRaw !== undefined) return envRaw === "1";
    return fileDiag().countTokensPassthrough === true;
}

/** ACP_COMPRESS_PROTOCOL > diagnostics.compressProtocol > "tools". Frozen at import time by callers. */
export function forceTextProtocol(): boolean {
    const envRaw = process.env.ACP_COMPRESS_PROTOCOL;
    if (envRaw !== undefined) return envRaw === "text";
    return fileDiag().compressProtocol === "text";
}

// --- wire-compat knobs living in the existing compat block ---

/** ACP_KEEP_RESPONSE_ID > compat.keepResponseId > false. */
export function keepResponseId(): boolean {
    const envRaw = process.env.ACP_KEEP_RESPONSE_ID;
    if (envRaw !== undefined) return envRaw === "1";
    return loadConfigFile().compat?.keepResponseId === true;
}

/** BILI_NO_CACHE_CONTROL > compat.noCacheControl > false. Historical quirk preserved in the env
 *  tier: ANY non-empty value (even "0") disables stamping; the file tier is a strict boolean. */
export function noCacheControl(): boolean {
    const envRaw = process.env.BILI_NO_CACHE_CONTROL;
    if (envRaw !== undefined) return envRaw.length > 0;
    return loadConfigFile().compat?.noCacheControl === true;
}

/** Config-file tiers of the storage knobs (#3040): single readers so the
 *  runtime-status surface and the store constructor report exactly what the
 *  file says (moved out of persist.ts, which used to be the only home). */
export function fileStorageUnified(): string | undefined {
    const v = loadConfigFile().storage?.unified;
    return typeof v === "string" ? v : undefined;
}

export function fileStorageJsonWriter(): string | undefined {
    const v = loadConfigFile().storage?.jsonWriter;
    return typeof v === "string" ? v : undefined;
}

export function fileStorageArchiveAfterDays(): number | undefined {
    const v = loadConfigFile().storage?.archiveAfterDays;
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export function fileStorageWalJournalSizeLimit(): number | undefined {
    const v = loadConfigFile().storage?.walJournalSizeLimitBytes;
    return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
}

/** Default independent short-cycle GC TTL (hours) for ephemeral Antigravity subagent / /swarm sessions. */
const DEFAULT_SUBAGENT_GC_MAX_AGE_HOURS = 18;
const MIN_SUBAGENT_GC_MAX_AGE_HOURS = 1;
const MAX_SUBAGENT_GC_MAX_AGE_HOURS = 720;

export function clampSubagentGcMaxAgeHours(hours: number): number {
    return Math.min(MAX_SUBAGENT_GC_MAX_AGE_HOURS, Math.max(MIN_SUBAGENT_GC_MAX_AGE_HOURS, hours));
}

function fileSubagentGcMaxAgeHours(): number | null | undefined {
    const gc = loadConfigFile().sessions?.gc as Record<string, unknown> | undefined;
    if (!gc || !Object.prototype.hasOwnProperty.call(gc, "subagentMaxAgeHours")) return undefined;
    const v = gc.subagentMaxAgeHours;
    if (v === null || v === false) return null;
    if (typeof v === "number" && Number.isFinite(v)) {
        return v > 0 ? clampSubagentGcMaxAgeHours(v) : null;
    }
    return undefined;
}

/** BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS > sessions.gc.subagentMaxAgeHours > 18h.
 *  Positive finite values are safely clamped to [1, 720] hours; 0 / negative /
 *  "off" / "false" / null disables the independent short-cycle subagent tier. */
function resolveSubagentGcMaxAgeHours(
    env: NodeJS.ProcessEnv = process.env,
    fileHours?: number | null,
): number | null {
    const raw = env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
    if (raw !== undefined) {
        const trimmed = raw.trim().toLowerCase();
        if (trimmed !== "") {
            if (trimmed === "0" || trimmed === "off" || trimmed === "false" || trimmed === "disabled") return null;
            const n = Number(trimmed);
            if (!Number.isFinite(n)) return DEFAULT_SUBAGENT_GC_MAX_AGE_HOURS;
            return n > 0 ? clampSubagentGcMaxAgeHours(n) : null;
        }
    }
    if (fileHours === null) return null;
    if (typeof fileHours === "number" && Number.isFinite(fileHours)) {
        return fileHours > 0 ? clampSubagentGcMaxAgeHours(fileHours) : null;
    }
    return DEFAULT_SUBAGENT_GC_MAX_AGE_HOURS;
}

/** Resolved short-cycle GC max age in ms for ephemeral subagent / /swarm sessions, or null when disabled. */
export function subagentGcMaxAgeMs(
    env: NodeJS.ProcessEnv = process.env,
    fileHours: number | null | undefined = fileSubagentGcMaxAgeHours(),
): number | null {
    const hours = resolveSubagentGcMaxAgeHours(env, fileHours);
    return hours === null ? null : Math.round(hours * 3_600_000);
}

/** Default independent short-cycle GC TTL (hours) for Antigravity natively archived sessions. */
const DEFAULT_ARCHIVED_GC_MAX_AGE_HOURS = 24;
const MIN_ARCHIVED_GC_MAX_AGE_HOURS = 1;
const MAX_ARCHIVED_GC_MAX_AGE_HOURS = 720;

export function clampArchivedGcMaxAgeHours(hours: number): number {
    return Math.min(MAX_ARCHIVED_GC_MAX_AGE_HOURS, Math.max(MIN_ARCHIVED_GC_MAX_AGE_HOURS, hours));
}

function fileArchivedGcMaxAgeHours(): number | null | undefined {
    const gc = loadConfigFile().sessions?.gc as Record<string, unknown> | undefined;
    if (!gc || !Object.prototype.hasOwnProperty.call(gc, "archivedMaxAgeHours")) return undefined;
    const v = gc.archivedMaxAgeHours;
    if (v === null || v === false) return null;
    if (typeof v === "number" && Number.isFinite(v)) {
        return v > 0 ? clampArchivedGcMaxAgeHours(v) : null;
    }
    return undefined;
}

/** BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS > sessions.gc.archivedMaxAgeHours > 24h.
 *  Positive finite values are safely clamped to [1, 720] hours; 0 / negative /
 *  "off" / "false" / "disabled" / null disables the independent short-cycle archived tier. */
function resolveArchivedGcMaxAgeHours(
    env: NodeJS.ProcessEnv = process.env,
    fileHours?: number | null,
): number | null {
    const raw = env.BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS;
    if (raw !== undefined) {
        const trimmed = raw.trim().toLowerCase();
        if (trimmed !== "") {
            if (trimmed === "0" || trimmed === "off" || trimmed === "false" || trimmed === "disabled") return null;
            const n = Number(trimmed);
            if (!Number.isFinite(n)) return DEFAULT_ARCHIVED_GC_MAX_AGE_HOURS;
            return n > 0 ? clampArchivedGcMaxAgeHours(n) : null;
        }
    }
    if (fileHours === null) return null;
    if (typeof fileHours === "number" && Number.isFinite(fileHours)) {
        return fileHours > 0 ? clampArchivedGcMaxAgeHours(fileHours) : null;
    }
    return DEFAULT_ARCHIVED_GC_MAX_AGE_HOURS;
}

/** Resolved short-cycle GC max age in ms for Antigravity natively archived sessions, or null when disabled. */
export function archivedGcMaxAgeMs(
    env: NodeJS.ProcessEnv = process.env,
    fileHours: number | null | undefined = fileArchivedGcMaxAgeHours(),
): number | null {
    const hours = resolveArchivedGcMaxAgeHours(env, fileHours);
    return hours === null ? null : Math.round(hours * 3_600_000);
}


/** Tiered storage-migration switch (#2671): legacy | shadow | full | sqlite.
 *  Lives here per the env-var discipline — env tier BILI_STORAGE_UNIFIED
 *  (1/true = shadow, full/unified = full, sqlite = pure-sqlite, 0/false/legacy/
 *  garbage = legacy) wins over the config-file `storage.unified` value (strict
 *  spellings). "sqlite" is a first-class spelling that behaves exactly like
 *  "full" for the store machinery (index is the load path, unified-first reads)
 *  but flips the `storage.jsonWriter` DEFAULT to off — the SQLite index becomes
 *  the only persistent copy (the Phase 3 #2960 jsonWriter-off posture). The
 *  absent default is pure-sqlite: after the dual-write fleet ran since #3818
 *  with digest reconciliation holding, JSON envelopes stop being written by
 *  default; explicit "full" keeps the historical #3818 semantics (dual-write
 *  by default), and "legacy" remains the one-line escape hatch. */
export type StorageMode = "legacy" | "shadow" | "full";

/** Resolve the unified-storage level. Pure: env + file tier value in, mode out
 *  (total function — never throws; an explicit legacy or a garbage spelling
 *  degrades to legacy, only full absence lands on the default). */
/** #3901/#3463: session retention window in days. Sessions whose
 *  updated_at is older than the cutoff are archived by gc() (export +
 *  tombstone + CAS release). 0 disables the age sweep entirely. env
 *  BILI_STORAGE_ARCHIVE_AFTER_DAYS > file storage.archiveAfterDays >
 *  default 365. */
export function resolveArchiveAfterDays(env: NodeJS.ProcessEnv = process.env, fileDays?: number): number {
    const raw = env.BILI_STORAGE_ARCHIVE_AFTER_DAYS?.trim();
    if (raw !== undefined && raw !== "") {
        const n = Number.parseInt(raw, 10);
        if (Number.isFinite(n) && n >= 0) return n;
    }
    if (typeof fileDays === "number" && Number.isFinite(fileDays) && fileDays >= 0) return fileDays;
    return 365;
}

export function resolveStorageMode(env: NodeJS.ProcessEnv = process.env, fileUnified?: string): StorageMode {
    const raw = env.BILI_STORAGE_UNIFIED?.trim().toLowerCase();
    if (raw) {
        if (raw === "full" || raw === "unified" || raw === "sqlite") return "full";
        if (raw === "1" || raw === "true" || raw === "shadow") return "shadow";
        return "legacy";
    }
    const file = fileUnified?.trim().toLowerCase();
    if (file === "full" || file === "sqlite") return "full";
    if (file === "shadow") return "shadow";
    if (file) return "legacy";
    return "full";
}

/** Whether the RAW unified selection is the pure-sqlite posture: the spelling
 *  is "sqlite" (either tier) or absent everywhere (the default flipped to
 *  pure-sqlite). Explicit "full"/"shadow"/"legacy" (and garbage, which degrades
 *  to legacy) are not. This — not the resolved machine mode — decides the
 *  jsonWriter default, so `full` and `sqlite` stay distinct knobs even though
 *  both resolve to the same store machinery. */
export function unifiedSelectionIsSqlite(env: NodeJS.ProcessEnv = process.env, fileUnified?: string): boolean {
    const raw = env.BILI_STORAGE_UNIFIED?.trim().toLowerCase();
    if (raw) return raw === "sqlite";
    const file = fileUnified?.trim().toLowerCase();
    return file === undefined || file === "" || file === "sqlite";
}

/** Phase 3 JSON-envelope switch (#2960), tri-state: was the JSON envelope
 *  WRITER explicitly turned on or off? Env BILI_STORAGE_JSON_WRITER
 *  (0/false/off = off; 1/true/on = on) wins over the config-file
 *  `storage.jsonWriter` value (strict "off"/"on" spellings); absent or garbage
 *  = unset, so the unified selection decides the default. */
export function resolveJsonWriterChoice(env: NodeJS.ProcessEnv = process.env, fileValue?: string): "on" | "off" | "unset" {
    const raw = env.BILI_STORAGE_JSON_WRITER?.trim().toLowerCase();
    if (raw === "0" || raw === "false" || raw === "off") return "off";
    if (raw === "1" || raw === "true" || raw === "on") return "on";
    const file = fileValue?.trim().toLowerCase();
    if (file === "off") return "off";
    if (file === "on") return "on";
    return "unset";
}

/** Effective JSON-writer-off decision. Pure-sqlite selections (spelling
 *  "sqlite" or absent) DEFAULT to off — the SQLite index is the only
 *  persistent copy (reads were already unified-first since #2671; boot
 *  enumerates the index union since #2992). Explicit "full" keeps the
 *  historical #3818 dual-write default. An explicit on/off at either tier
 *  overrides the default. Only honored when the effective mode is full on the
 *  sqlite backend — under shadow/legacy the JSON file remains the sole source
 *  of truth, and the persist constructor ignores a requested off with a
 *  one-time warning. Rollback: storage.jsonWriter=on or
 *  BILI_STORAGE_JSON_WRITER=1 (index-only sessions keep loading via the boot
 *  union, and replicas/restore re-materialize envelopes). */
export function effectiveJsonWriterOff(env: NodeJS.ProcessEnv = process.env, fileValue?: string, fileUnified?: string): boolean {
    const choice = resolveJsonWriterChoice(env, fileValue);
    if (choice !== "unset") return choice === "off";
    return unifiedSelectionIsSqlite(env, fileUnified);
}

/** Was off REQUESTED explicitly (env spelling or file "off")? Used by the
 *  persist constructor to warn once when the request cannot take effect
 *  (shadow/legacy), distinguishing it from the pure-sqlite default being in
 *  effect. */
export function jsonWriterOffRequested(env: NodeJS.ProcessEnv = process.env, fileValue?: string): boolean {
    return resolveJsonWriterChoice(env, fileValue) === "off";
}

export function resolveStorageWalJournalSizeLimit(env: NodeJS.ProcessEnv = process.env, fileValue?: number): number {
    const raw = env.BILI_STORAGE_WAL_JOURNAL_SIZE_LIMIT_BYTES?.trim();
    if (raw) {
        const n = Number(raw);
        if (Number.isInteger(n) && n > 0) return n;
    }
    if (typeof fileValue === "number" && Number.isInteger(fileValue) && fileValue > 0) return fileValue;
    return WAL_JOURNAL_SIZE_LIMIT;
}

// --- live uncached env-reading helpers (consolidated from ad-hoc call sites) ---

/** BILI_IMAGE_TOKEN_CAP (live): positive integer per-image token cap, or undefined. */
export function imageTokenCapEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
    const v = Number(env.BILI_IMAGE_TOKEN_CAP ?? "");
    return Number.isInteger(v) && v > 0 ? v : undefined;
}

/** BILI_IMAGE_BILLING (live): explicit "pixels" | "bytes" override, or undefined. */
export function imageBillingEnv(env: NodeJS.ProcessEnv = process.env): "pixels" | "bytes" | undefined {
    const raw = env.BILI_IMAGE_BILLING;
    return raw === "pixels" || raw === "bytes" ? raw : undefined;
}

/** FOLD_RECONCILE_DEBUG (live): emit fold-reconcile stderr diagnostics when "1". */
export function foldReconcileDebugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.FOLD_RECONCILE_DEBUG === "1";
}

/** Standard HTTP(S)_PROXY env tier for models.dev registry fetches (live). */
export function registryProxyEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY || undefined;
}

/** BILI_LAUNCHER_MODEL_WINDOWS raw JSON channel handed over by a launcher. */
export function launcherModelWindowsRaw(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.BILI_LAUNCHER_MODEL_WINDOWS;
}

/** BILI_LAUNCHER_MODEL_MAX_OUTPUTS raw JSON channel handed over by a launcher. */
export function launcherModelMaxOutputsRaw(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.BILI_LAUNCHER_MODEL_MAX_OUTPUTS;
}

/** BILI_LAUNCH_TOKEN (live): trimmed launcher handshake token, or undefined. */
export function launchTokenEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.BILI_LAUNCH_TOKEN?.trim() || undefined;
}

/** BILI_PARENT_PID (live): integer parent watchdog PID (NaN when unset/invalid). */
export function parentWatchPidEnv(env: NodeJS.ProcessEnv = process.env): number {
    return Number.parseInt(env.BILI_PARENT_PID ?? "", 10);
}

/** BILI_LAUNCHER_LANE (live): trimmed launcher lane name, or undefined. */
export function launcherLaneEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.BILI_LAUNCHER_LANE?.trim() || undefined;
}

/** SPAWN_FINGERPRINT_ENV (live): spawner-provided code digest for instance matching. */
export function spawnFingerprintEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env[SPAWN_FINGERPRINT_ENV];
}

/** Retired BILI_STREAM_STALL_MS env value surfaced at startup so stale exports warn. */
export function retiredStreamStallEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
    return env.BILI_STREAM_STALL_MS;
}

/** BILI_STRICT_PORT (live): fail fast on EADDRINUSE instead of laddering ports. */
export function strictPortEnv(env: NodeJS.ProcessEnv = process.env): boolean {
    return env.BILI_STRICT_PORT === "1";
}

/** UPGRADE_REPLACEMENT_ENV (live): self-restart replacement must own its predecessor port. */
export function upgradeReplacementEnv(env: NodeJS.ProcessEnv = process.env): boolean {
    return env[UPGRADE_REPLACEMENT_ENV] === "1";
}

/** Active top-level env override pairs reported in the startup banner. */
export function startupEnvKnobSummary(env: NodeJS.ProcessEnv = process.env): string[] {
    const envKnobs: string[] = [];
    if (env.ACP_PASSTHROUGH !== undefined) envKnobs.push(`ACP_PASSTHROUGH=${env.ACP_PASSTHROUGH}`);
    if (env.ACP_MODEL_CONTEXT_LIMIT !== undefined) envKnobs.push(`ACP_MODEL_CONTEXT_LIMIT=${env.ACP_MODEL_CONTEXT_LIMIT}`);
    if (env.ACP_COMPRESS_TOOL !== undefined) envKnobs.push(`ACP_COMPRESS_TOOL=${env.ACP_COMPRESS_TOOL}`);
    if (env.ACP_COMPRESS_NUDGE !== undefined) envKnobs.push(`ACP_COMPRESS_NUDGE=${env.ACP_COMPRESS_NUDGE}`);
    if (env.BILI_PERSIST !== undefined) envKnobs.push(`BILI_PERSIST=${env.BILI_PERSIST}`);
    return envKnobs;
}
