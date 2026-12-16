import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { configFile } from "../paths.js";
import { log as loggerLog } from "../logger.js";
import type { CompressSettings } from "./compress-types.js";
import type { FileConfig } from "./file-types.js";
import type { ResignFileSettings } from "./route-types.js";
import { COMPRESS_SETTING_FIELDS } from "./parse-compress.js";

export { COMPRESS_SETTING_FIELDS };

/** Single source of truth for top-level config keys whose edits only take
 *  effect after restarting the proxy process. Consumed by both `web/api.ts`
 *  (PUT /__bili/config response) and `server/admin.ts` (reload/health diff). */
export const RESTART_REQUIRED_CONFIG_KEYS = [
    "host",
    "port",
    "upstream",
    "logFile",
    "sessionHeader",
    "mitm",
    "storage",
] as const;

export function captureRestartConfigValues(
    raw: Record<string, unknown>,
    env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
    const out: Record<string, string> = {};
    for (const k of RESTART_REQUIRED_CONFIG_KEYS) {
        out[k] = raw[k] === undefined ? "__undefined__" : JSON.stringify(raw[k]);
    }
    const rawCompress = raw.compress && typeof raw.compress === "object" && !Array.isArray(raw.compress)
        ? (raw.compress as CompressSettings)
        : undefined;
    out["compress.messageTimestamps"] = String(resolveMessageTimestamps(rawCompress, env));
    const rawObjVal = (obj: unknown, key: string): string => {
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "__undefined__";
        const val = (obj as Record<string, unknown>)[key];
        return val === undefined ? "__undefined__" : JSON.stringify(val);
    };
    out["persist.enabled"] = rawObjVal(raw.persist, "enabled");
    out["persist.debounceMs"] = rawObjVal(raw.persist, "debounceMs");
    const rawSessions = raw.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)
        ? (raw.sessions as Record<string, unknown>)
        : undefined;
    out["sessions.dir"] = rawObjVal(rawSessions, "dir");
    out["sessions.max"] = rawObjVal(rawSessions, "max");
    out["sessions.warmMax"] = rawObjVal(rawSessions, "warmMax");
    out["sessions.warmMaxBytes"] = rawObjVal(rawSessions, "warmMaxBytes");
    out["sessions.residentMaxBytes"] = rawObjVal(rawSessions, "residentMaxBytes");
    out["sessions.gc.intervalMs"] = rawObjVal(rawSessions?.gc, "intervalMs");
    out["diagnostics.logRetentionHours"] = rawObjVal(raw.diagnostics, "logRetentionHours");
    out["diagnostics.logBudgetBytes"] = rawObjVal(raw.diagnostics, "logBudgetBytes");
    out["compress.cacheLedgerLinesMax"] = rawObjVal(rawCompress, "cacheLedgerLinesMax");
    out["compress.foldMaxOrder"] = rawObjVal(rawCompress, "foldMaxOrder");
    out["compress.foldFastResendDelta"] = rawObjVal(rawCompress, "foldFastResendDelta");
    return out;
}

export function diffRestartRequiredKeys(
    prev: Record<string, unknown>,
    next: Record<string, unknown>,
    env: NodeJS.ProcessEnv = process.env,
): string[] {
    const before = captureRestartConfigValues(prev, env);
    const after = captureRestartConfigValues(next, env);
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    const changed: string[] = [];
    for (const k of keys) {
        if (before[k] !== after[k]) changed.push(k);
    }
    return changed;
}

export function safeReadJson(path: string): unknown {
    try {
        // Strip a leading UTF-8 BOM: Windows Notepad saves UTF-8 "with BOM",
        // and JSON.parse("\uFEFF...") throws SyntaxError, silently dropping
        // the whole config file.
        const raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
        return JSON.parse(raw);
    } catch (e) {
        // Surface config parse failures instead of silently swallowing them;
        // a malformed providers file would otherwise run the proxy with
        // defaults and the user would not know why routing is wrong.
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            loggerLog("error", `[acp-config] failed to parse ${path}: ${String(e)}`);
        }
        return undefined;
    }
}

// #1815: a top-level key the loader does not consume must not vanish without
// feedback — a misplaced key (e.g. "promptPack" at root instead of under
// "compress") was dropped silently, violating the never-silently-drop-user-
// config rule (§7.3). Compile-time exhaustive mirror of FileConfig: adding a
// field to FileConfig without updating this map fails `tsc --noEmit`.
const KNOWN_TOP_LEVEL_KEYS_MAP = {
    port: true,
    host: true,
    upstream: true,
    providersPath: true,
    providers: true,
    modelEndpointPatterns: true,
    proxy: true,
    modelContextLimit: true,
    sessionHeader: true,
    log: true,
    debug: true,
    dumpSse: true,
    passthrough: true,
    autoUpdate: true,
    autoRestartOnUpdate: true,
    updateTag: true,
    advisoryCheck: true,
    advisoryUrl: true,
    releaseNotesCheck: true,
    releaseNotesUrl: true,
    remoteAnnouncementsUrl: true,
    upstreamProxy: true,
    upstreamProxyMode: true,
    logFile: true,
    compress: true,
    promptCache: true,
    mitm: true,
    snapshot: true,
    maskHosts: true,
    subagentSplit: true,
    personaSplit: true,
    forkAdoption: true,
    affinitySimhash: true,
    resumeInheritance: true,
    chainContentDetection: true,
    chainEgressStamp: true,
    stableSystemAnchor: true,
    rollout: true,
    dsh: true,
    compat: true,
    imageBilling: true,
    imageTokenCap: true,
    claude: true,
    native: true,
    resign: true,
    // #5706: FileConfig.opencode (upstream opencode lane block, src/agent/opencode-native.ts).
    pi: true,
    opencode: true,
    storage: true,
    security: true,
    // #4899: per-model billing prices (web panel pricing editor).
    billing: true,
    // #2030 subsystem blocks:
    network: true,
    persist: true,
    sessions: true,
    plugin: true,
    update: true,
    diagnostics: true,
    fakeCompletion: true,
    codexCompact: true,
    ccrRetrievalTtlMs: true,
    decompressTmpCap: true,
    autoModeForge: true,
    imageRescale: true,
    guardrails: true,
    // #3376:
    cacheKeepalive: true,
    // #6003 phase 2: user-registerable egress body-rewrite pipeline.
    egressTransforms: true,
} as const satisfies Record<keyof FileConfig, true>;

export const KNOWN_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(Object.keys(KNOWN_TOP_LEVEL_KEYS_MAP));

// Deduped per unique key set per process (same pattern as
// seenAbsorbDivergenceWarnings): loadConfigFile() runs on every config read,
// so without this one startup would log the same warning several times.
const seenUnknownTopLevelKeySignatures = new Set<string>();
const seenInertConfigKeySignatures = new Set<string>();

function isNonEmptyPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length > 0;
}

function isNonEmptyString(value: unknown): boolean {
    return typeof value === "string" && value.trim().length > 0;
}

export function collectUnknownTopLevelKeys(obj: Record<string, unknown>): string[] {
    // #3651: the removed top-level allowDshCompaction key gets its own deprecation
    // note (warnRemovedDshAllowKey) — exclude it here so it isn't named twice.
    // #6132: the experimental fold-point relocation keys were REMOVED entirely
    // (v1 #5471 + unreleased v2 #5949) — they parse nowhere and are inert at
    // every level. Named here (not in the generic unknown-key warning) with
    // the removal reason, like allowDshCompaction (#3651).
    return Object.keys(obj).filter(
        (key) =>
            !KNOWN_TOP_LEVEL_KEYS.has(key) &&
            key !== "allowDshCompaction" &&
            key !== "imageCompression" &&
            key !== "compressAtFoldPoint" &&
            key !== "compressAtFoldPointClearThinking",
    );
}

/** Collect upstream-only or retired config keys that are tolerated for schema
 *  compatibility but have no runtime effect in Antigravity single-line mode. */
export function collectInertAntigravityConfigKeys(obj: Record<string, unknown>): string[] {
    const inert: string[] = [];

    if (isNonEmptyPlainObject(obj.cacheKeepalive)) {
        const ck = obj.cacheKeepalive;
        const onlyExplicitFalse = Object.keys(ck).length === 1 && ck.enabled === false;
        if (!onlyExplicitFalse) inert.push("cacheKeepalive");
    }
    if (isNonEmptyPlainObject(obj.rollout)) inert.push("rollout");
    if (obj.autoUpdate === true) inert.push("autoUpdate");
    if (obj.autoRestartOnUpdate === true) inert.push("autoRestartOnUpdate");
    if (isNonEmptyString(obj.updateTag)) inert.push("updateTag");
    if (obj.advisoryCheck === true) inert.push("advisoryCheck");
    if (obj.releaseNotesCheck === true) inert.push("releaseNotesCheck");
    if (isNonEmptyString(obj.advisoryUrl)) inert.push("advisoryUrl");
    if (isNonEmptyString(obj.releaseNotesUrl)) inert.push("releaseNotesUrl");
    if (isNonEmptyString(obj.remoteAnnouncementsUrl)) inert.push("remoteAnnouncementsUrl");
    if (isNonEmptyPlainObject(obj.update)) inert.push("update");
    if (isNonEmptyPlainObject(obj.pi)) inert.push("pi");
    if (isNonEmptyPlainObject(obj.opencode)) inert.push("opencode");
    if (isNonEmptyPlainObject(obj.dsh)) inert.push("dsh");

    if (isNonEmptyPlainObject(obj.compress) && isNonEmptyPlainObject(obj.compress.outputSteering)) {
        inert.push("compress.outputSteering");
    }
    if (isNonEmptyPlainObject(obj.guardrails)) {
        for (const sub of ["bashTimeout", "maxOutputBytes", "repetition"] as const) {
            if (obj.guardrails[sub] !== undefined && obj.guardrails[sub] !== null) {
                inert.push(`guardrails.${sub}`);
            }
        }
    }
    if (isNonEmptyPlainObject(obj.storage)) {
        if (obj.storage.sqliteAutoDownload === true) inert.push("storage.sqliteAutoDownload");
        if (isNonEmptyString(obj.storage.backend)) {
            const b = String(obj.storage.backend).trim().toLowerCase();
            if (b !== "sqlite" && b !== "node:sqlite") inert.push("storage.backend");
        }
        if (isNonEmptyPlainObject(obj.storage.mysql)) inert.push("storage.mysql");
    }

    return [...new Set(inert)].sort();
}

export function warnUnknownTopLevelKeys(obj: Record<string, unknown>): void {
    const unknown = collectUnknownTopLevelKeys(obj);
    if (unknown.length === 0) return;
    const signature = [...unknown].sort().join("\u0000");
    if (seenUnknownTopLevelKeySignatures.has(signature)) return;
    seenUnknownTopLevelKeySignatures.add(signature);
    const misplaced = unknown.filter((key) => COMPRESS_SETTING_FIELDS.has(key));
    const hint = misplaced.length > 0
        ? ` — ${misplaced.map((k) => `"${k}" belongs under "compress" (did you mean "compress.${k}"?)`).join("; ")}`
        : "";
    loggerLog("warn", `[acp-config] ignoring unknown top-level config key(s): ${unknown.join(", ")}${hint}`);
}

export function warnInertAntigravityConfigKeys(obj: Record<string, unknown>): void {
    const inert = collectInertAntigravityConfigKeys(obj);
    if (inert.length === 0) return;
    const signature = inert.join("\u0000");
    if (seenInertConfigKeySignatures.has(signature)) return;
    seenInertConfigKeySignatures.add(signature);
    loggerLog(
        "warn",
        `[acp-config] ignoring inert upstream-only config key(s) in Antigravity single-line mode: ${inert.join(", ")} (tolerated for schema compatibility; no runtime effect here)`,
    );
}

// #2078: parse-once cache for loadConfigFile(). Every knob resolves its file
// tier through this reader per call (~5-10 calls per request once #2030
// landed), and each call used to do a full readFileSync + JSON.parse. The raw
// file TEXT is the invalidation key, deliberately NOT (mtime, size): back-to-
// back rewrites can land on the same sub-ms mtime on common filesystems
// (measured), so a stat-keyed cache serves stale values right after a web-UI
// Apply or a test-seam write. Re-reading the text per call is a page-cache hit
// (~µs); JSON.parse is the expensive half and now runs only when content
// actually changed. Hot-reload stays exact: any external rewrite is visible on
// the next call; a missing file is never cached (reappearing files show up
// immediately). Callers treat the returned object as READ-ONLY (shared across
// calls until the content changes) — audited: all current consumers only read
// fields.
let configFileCache: { raw: string; value: FileConfig } | null = null;

// #3572: bili's own config file is documented as JSONC — CONFIGURATION*.md show
// ```jsonc blocks whose first line is a // comment — but this reader used bare
// JSON.parse, so a file copied straight from the docs failed on the first // and
// EVERY key was silently dropped (one error line, no other signal; e.g. an
// update.registry mirror override never applied). Parse strict JSON first so a
// valid file takes the exact same path as before (zero behavior change), then
// fall back to jsonc-parser (comments + trailing commas) — the same way the repo
// already read opencode's own JSONC configs upstream (parseConfigText, src/client-config.ts).
// A genuinely malformed file still fails LOUDLY: jsonc-parser reports the first
// error and we rethrow it as a SyntaxError, so the caller's catch logs + caches {}
// exactly as it did for JSON.parse failures.
export function parseBiliConfig(raw: string): unknown {
    try {
        return JSON.parse(raw);
    } catch {
        const errors: ParseError[] = [];
        const value = parseJsonc(raw, errors, { allowTrailingComma: true });
        if (errors.length === 0) return value;
        const first = errors[0];
        throw new SyntaxError(`invalid JSON/JSONC at ${lineColumnOf(raw, first.offset)}: ${printParseErrorCode(first.error)}`);
    }
}

function lineColumnOf(text: string, offset: number): string {
    let line = 1;
    let column = 1;
    for (let i = 0; i < offset && i < text.length; i++) {
        if (text.charAt(i) === "\n") { line++; column = 1; } else column++;
    }
    return `line ${line} column ${column}`;
}

export function loadConfigFile(strict = false): FileConfig {
    const path = configFile();
    let raw: string | undefined;
    let value: FileConfig | undefined;
    try {
        raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
        const cached = configFileCache;
        if (!strict && cached && cached.raw === raw) return cached.value;
        const parsed: unknown = parseBiliConfig(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            warnUnknownTopLevelKeys(obj);
            warnInertAntigravityConfigKeys(obj);
            warnInertResignPassthrough(obj);
            value = obj as FileConfig;
        } else {
            if (strict) throw new SyntaxError("config must be a JSON object");
            value = {};
        }
    } catch (e) {
        if (strict) throw e;
        // Same surface as safeReadJson: silent on ENOENT, loud otherwise.
        // Corrupt-but-present content IS cached (as {}) so one bad save does
        // not re-log and re-fail-parse on every knob call until it is fixed.
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            loggerLog("error", `[acp-config] failed to parse ${path}: ${String(e)}`);
        }
        if (raw !== undefined) value = {};
    }
    if (raw === undefined || value === undefined) return {};
    configFileCache = { raw, value };
    return value;
}

/** #2960⑥ (config epoch): stable identity of the config FILE SOURCE right now —
 *  sha256(raw text). Sessions stamp this next to their effectiveConfig snapshot
 *  so readers can detect that the snapshot was resolved from a source that no
 *  longer exists (file edited since the last wire request) and re-resolve from
 *  the live file instead of serving the stale cascade. Content-only hash:
 *  identical bytes at different BILI_CONFIG_FILE paths are the same settings
 *  (so cross-instance stamps validate — and that is correct, the resolved
 *  file tier is identical), while any edit diverges the hash. Deliberately
 *  NOT path-keyed: golden drives run in mkdtemp dirs and a path component
 *  would make every run's metadata digest unique. Cost mirrors
 *  loadConfigFile()'s own per-call read (page-cache hit, ~µs). */
export function configFileEpoch(): string {
    let raw: string;
    try {
        raw = readFileSync(configFile(), "utf8").replace(/^\uFEFF/, "");
    } catch {
        raw = "";
    }
    return createHash("sha256").update(raw).digest("hex");
}

/** The scheme bili can re-sign out of the box: Huawei CodeArts APIG's
 *  SDK-HMAC-SHA256. The `resign` block is keyed by signature scheme name
 *  (lowercase, as it appears on the wire's Authorization header) so the
 *  field stays generic — adding a second re-signable scheme later adds a
 *  key, not a redesign (#1884). */
const RESIGN_BUILTIN_SCHEME = "sdk-hmac-sha256";

let inertResignPassthroughSignature: string | null = null;

function warnInertResignPassthrough(obj: Record<string, unknown>): void {
    const inert: string[] = [];
    const consider = (map: unknown, providerBlockFor: (key: string) => ResignFileSettings | undefined): void => {
        if (!map || typeof map !== "object" || Array.isArray(map)) return;
        for (const [key, val] of Object.entries(map as Record<string, unknown>)) {
            if (key === RESIGN_BUILTIN_SCHEME) continue;
            const block = val !== null && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
            if (block["passthrough"] !== true) continue;
            // Same enabled cascade as resolveResignSettings (env > provider >
            // file > default-true), read straight off the parsed object so the
            // hook never re-enters loadConfigFile (it runs mid-parse).
            const fileBlock = ((obj.resign as Record<string, ResignFileSettings> | undefined) ?? {})[key];
            const providerBlock = providerBlockFor(key);
            const enabled = process.env.BILI_RESIGN !== undefined
                ? process.env.BILI_RESIGN !== "0"
                : providerBlock?.enabled !== undefined
                    ? providerBlock.enabled
                    : fileBlock?.enabled !== false;
            if (enabled) inert.push(key);
        }
    };
    consider(obj.resign, () => undefined);
    const providers = obj.providers;
    if (providers && typeof providers === "object" && !Array.isArray(providers)) {
        for (const entry of Object.values(providers as Record<string, unknown>)) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
            const pmap = (entry as Record<string, unknown>).resign;
            if (pmap === undefined) continue;
            consider(pmap, (key) => ((pmap as Record<string, ResignFileSettings> | undefined) ?? {})[key]);
        }
    }
    inert.sort();
    const sig = inert.join(",");
    if (sig === "" || sig === inertResignPassthroughSignature) return;
    inertResignPassthroughSignature = sig;
    const list = inert.map((k) => `resign["${k}"].passthrough`).join(", ");
    loggerLog("warn", `[acp-config] ${list}=true is INERT — since the #2090 compress-or-refuse contract, unsigned pass-through exists ONLY for the built-in scheme "${RESIGN_BUILTIN_SCHEME}"; those signed requests stay REFUSED until bili ships a re-signer for them. Restore pre-resign handling with resign["<scheme>"].enabled=false or BILI_RESIGN=0 (the upstream will then reject the rewritten bodies).`);
}

/** #1660: the self-managed zone port base. Every launcher-spawned lane
 *  binds here by default instead of an OS-assigned ephemeral port: a stable
 *  origin survives instance death, and the proxy child's EADDRINUSE ladder
 *  (+1 per attempt) resolves collisions deterministically with a sticky
 *  record (instance.ts port-zone.json). 18787 sits below the Linux ephemeral
 *  range (32768–60999) so the ladder never lands on OS-assigned ports; 8787
 *  stays reserved as the USER zone (manual `bili start`). Env BILI_ZONE_PORT
 *  overrides the base for the whole zone. */
const ZONE_PORT_BASE = 18787;

export function resolveZonePortBase(env: NodeJS.ProcessEnv = process.env): number {
    const fromEnv = Number.parseInt(env.BILI_ZONE_PORT ?? "", 10);
    if (Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536) return fromEnv;
    return ZONE_PORT_BASE;
}


/** #4313 (PR #5236; default-on follow-up): global message-timestamp display gate.
 *  BILI_MESSAGE_TIMESTAMPS follows BILI_RESIGN semantics — defined and not
 *  "0" enables; any other value disables even against an explicit file true;
 *  unset ⇒ file `compress.messageTimestamps !== false` (code-level fallback is
 *  true; this repo's `bili-antigravity.json` explicitly sets `false` so
 *  Antigravity desktop sessions keep timestamp rendering off unless opted in).
 *  First-sight immutable stamps are deterministic render inputs (never wall
 *  clock at render time), so bytes stay stable turn over turn.
 *  Opt-out: file `compress.messageTimestamps: false` or env "0" keeps every
 *  byte identical to pre-#4313 master. GLOBAL level only: provider/model
 *  settings are ignored because the gate flows into one shared CompressionCore
 *  + prompt exits resolved at engine creation (#394 single-instance
 *  assumption). Storage-layer stamping (v10 ts column, ledger rows) runs
 *  regardless of this flag, so opting in later renders full history times.
 *  NOTE: tests/preload-test-env.mjs pins the display gate OFF for the whole
 *  suite so byte-comparing baselines keep their pre-feature wire bytes. */
export function resolveMessageTimestamps(fileCompress?: CompressSettings, env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = env.BILI_MESSAGE_TIMESTAMPS;
    if (raw !== undefined) return raw !== "0";
    return fileCompress?.messageTimestamps !== false;
}


/** Template written on first run so the user has a file to edit instead
 *  of having to invent the path/schema. Left empty on purpose: the proxy
 *  can't guess your provider, so we don't put a fake one. Configure your
 *  providers (see `bili-antigravity.json` / README), then restart `bili`. */
const TEMPLATE_CONFIG = `{
  "providers": {
  }
}`;

/** On first run, seed a template config file next to where loadOptions reads.
 *  Idempotent: never overwrites an existing file. Returns true if it created
 *  one. Non-fatal: if the dir isn't writable, we fall through to defaults and
 *  the proxy still runs. */
export function ensureConfigTemplate(): boolean {
    const p = configFile();
    if (existsSync(p)) return false;
    try {
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, TEMPLATE_CONFIG + "\n", "utf8");
        loggerLog("info", `[acp-config] created empty config at ${p} — add your providers (see bili-antigravity.json / README), then restart`);
        return true;
    } catch {
        return false;
    }
}
