/**
 * Generic diagnostics report builder (#3040).
 *
 * One reusable facility behind every web warning: assemble a ready-to-paste
 * diagnostic blob (environment facts + host client versions + sanitized bili
 * config + one topic-specific section) plus a prefilled GitHub issue link, so
 * any future warning can offer "copy diagnostics / report on GitHub" without
 * inventing its own plumbing. Consumers (one topic each): the SQLite legacy-only
 * degradation banner (`storage-legacy-only`), the snapshot-render shadow banner
 * (`snapshot-shadow`, #3756 follow-up), the compression-conflict banner
 * (`conflict-banner`, #3235), and the takeover-attribution banner
 * (`attribution`, #3581/#3651).
 *
 * #3611 enrichment: the first field reports showed the blob was not
 * diagnosable as-is — no client version, no config, no log evidence. Every
 * report now appends `--- host client versions ---` (observed client User-Agent
 * headers) and `--- bili config (secrets masked) ---`; the conflict-banner topic also gets
 * `--- recent conflict-related log lines ---` (the exact signatures a
 * maintainer greps to adjudicate a native-compaction episode).
 *
 * PUBLISH DISCIPLINE: the blob lands in a PUBLIC GitHub issue body (copied
 * verbatim AND embedded in the prefilled URL). Every byte passes redactForPublish
 * at the SINK (buildDiagnostics) — unconditional host masking + credential-shape
 * scrubbing, ignoring BILI_LOG_MASK_HOSTS so the local host-visibility preference
 * can never weaken the publish boundary (#3811/#4427). Per-section redaction
 * (config values, log tails, storage reason strings) runs upstream too; the sink
 * is the guarantee that NO topic — present or future — can leak a private host, a
 * credential shape, or a user-identifying home path (redactForPublish also rewrites
 * $HOME→~ across the whole blob) even if its author forgets. Only profile NAMES are
 * included; the storage force-retry lever keeps its absolute marker path for
 * actionability, but the sink ~-normalizes any $HOME prefix so no username reaches
 * the public body (#4427).
 *
 * Contract: NEVER throws — every fs/listSessions access is guarded so a
 * broken log file or an unbuilt store degrades the blob, not the endpoint.
 */

import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import { summarizeConflicts } from "../conflict-watch.js";
import { parseBiliConfig } from "../config.js";
import { recentClientUas } from "../client-ua-registry.js";
import { redactForPublish } from "../log-mask.js";
import { readLogFileLines } from "../log-file-lines.js";
import { getLogPath } from "../logger.js";
import { logGenerations } from "../log-retention.js";
import { configFile, defaultLogFile } from "../paths.js";
import { listSessions } from "../session.js";
import { safePrefix, safeSuffix } from "../text-safe.js";
import { storageDiagnosticsLines } from "../storage/runtime-status.js";
import { getBuildCommit, PACKAGE_NAME, VERSION } from "../version.js";

const GITHUB_NEW_ISSUE_URL = "https://github.com/ranxianglei/billion-context/issues/new";
const STORAGE_LOG_TAIL_LINES = 12;
// #3611: budgets keep the blob pasteable. The copy button carries it
// verbatim and is the reliable channel; the prefilled issues/new URL embeds
// the same blob in its query string, which on worst-case (full-budget,
// CJK-heavy) logs can still outgrow conservative proxy request-line limits.
export const CONFIG_SECTION_MAX_CHARS = 3200;
const CONFLICT_LOG_TAIL_LINES = 20;
const LOG_LINE_MAX_CHARS = 240;
// #4649: display budget for the observed-UA lines (the registry itself is
// bounded tighter — 24 families × 8 UAs — so the blob stays pasteable).
const OBSERVED_UA_LINES = 12;

function humanUptime(seconds: number): string {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
}

function baseLines(): string[] {
    return [
        `=== ${PACKAGE_NAME} diagnostics ===`,
        `generated: ${new Date().toISOString()}`,
        `bili version: ${VERSION} (commit ${getBuildCommit()})`,
        `node: ${process.version}`,
        `platform: ${process.platform} ${process.arch}`,
        `os: ${os.type()} ${os.release()}`,
        `uptime: ${humanUptime(process.uptime())}`,
    ];
}

// #3813: keep tail collection shared if a topic needs both kinds of evidence.
let candidateLogReads = 0;

/** Collect bounded chronological tails, starting with the newest generation.
 *  Once a requested tail is full, older files cannot contribute to it. Each
 *  needed file is still streamed to its end to select its newest matches. */
async function candidateLogTails(needStorage: boolean, needConflict: boolean): Promise<{
    storage: string[];
    conflict: string[];
    /** Needed files that could not be read — the tails are then INCOMPLETE
     *  even if older readable generations fill the remaining slots. */
    unreadable: string[];
}> {
    candidateLogReads += 1;
    const storage: string[] = [];
    const conflict: string[] = [];
    const unreadable: string[] = [];
    const pushBounded = (into: string[], line: string, cap: number): void => {
        into.push(line);
        if (into.length > cap) into.shift();
    };
    try {
        const files = logGenerations(getLogPath() ?? defaultLogFile());
        for (let i = files.length - 1; i >= 0; i--) {
            const storageRemaining = needStorage ? STORAGE_LOG_TAIL_LINES - storage.length : 0;
            const conflictRemaining = needConflict ? CONFLICT_LOG_TAIL_LINES - conflict.length : 0;
            if (storageRemaining === 0 && conflictRemaining === 0) break;
            const fileStorage: string[] = [];
            const fileConflict: string[] = [];
            for await (const line of readLogFileLines(files[i]!.path, { onError: (f) => unreadable.push(f) })) {
                if (storageRemaining > 0 && line.includes("[storage]")) pushBounded(fileStorage, line, storageRemaining);
                if (conflictRemaining > 0 && CONFLICT_LOG_PATTERNS.some((p) => line.includes(p))) {
                    pushBounded(fileConflict, line, conflictRemaining);
                }
            }
            storage.unshift(...fileStorage);
            conflict.unshift(...fileConflict);
        }
    } catch {
        // Enumeration or iteration blew up: report nothing rather than a
        // half-scan dressed as the full retained history.
        return { storage: [], conflict: [], unreadable: ["*"] };
    }
    return { storage, conflict, unreadable };
}

/** Last N `[storage]` lines collected for this report ([] when none match). #4427:
 * these are VERBATIM on-disk bytes (written under whatever BILI_LOG_MASK_HOSTS
 * was in effect), so each line gets the same publish-boundary redaction +
 * length bound as conflictLogTail — a [storage] line can carry a URL with
 * credentials, a private host, or an absolute path. */
function storageLogTail(lines: string[]): string[] {
    return lines.map((l) => {
        const masked = redactForPublish(l);
        return masked.length > LOG_LINE_MAX_CHARS ? safePrefix(masked, LOG_LINE_MAX_CHARS - 1) + "…" : masked;
    });
}

// #3611: the evidence chain of a dsh native-compaction episode, exactly what a
// maintainer greps to adjudicate one — direct-bypass refusals (takeover gate),
// routed-call refusals (#1729), the destruction verdict (#2193), successful
// rebases (#2432), and the web-app preset notice that says whether the #3354
// load-time overlay applies to this machine's profiles.
// #4649: the same evidence chain for the codex lane — before these entries a
// codex conflict report matched ZERO lines and could not be adjudicated
// without a manual log round-trip (#4648). One entry per distinct message
// shape (a shape may fire on more than one site): the not-intercepted forward
// (src/server/handle.ts), the inline auto-compact detection + rebase
// (#3008/#2372, both openai and responses wires), the intercepted forge
// (trigger form AND endpoint form share the prefix), and the forge failure
// that passes through (upstream src/server/prepare-responses.ts).
const CONFLICT_LOG_PATTERNS = [
    "takeover gate refused",
    "dsh native compaction call identified",
    "compression substrate appears destroyed",
    "native compaction boundary",
    "profile bundles include @deepseek-ai/dsh-web-app",
    "codex compaction_trigger request not intercepted",
    "codex local auto-compaction detected",
    "codex compact intercepted",
    "codex compact forge failed",
    "v1internal",
    "thoughtSignature",
    "HTTP 429",
];

function conflictLogTail(lines: string[]): string[] {
    return lines.map((l) => {
        // #3811: redactForPublish scrubs credential shapes AND masks URL hosts
        // unconditionally, so under BILI_LOG_MASK_HOSTS=0 (real hosts in the
        // on-disk log) the published tail still cannot leak them.
        const masked = redactForPublish(l);
        return masked.length > LOG_LINE_MAX_CHARS ? safePrefix(masked, LOG_LINE_MAX_CHARS - 1) + "…" : masked;
    });
}

function safeSessionCount(): number {
    try { return listSessions().length; } catch { return -1; }
}

/** Conflict-ledger summary for the topic section; null on any failure (the
 * endpoint degrades, never throws). */
function safeConflictSummary(): ReturnType<typeof summarizeConflicts> | null {
    try { return summarizeConflicts(listSessions()); } catch { return null; }
}

/** #3235: the conflict banner's diagnostic section — the aggregated ledger the
 * banner itself renders from, plus the newest events (detail strings are
 * technical evidence lines, e.g. "framing absent [inferred]"; session ids are
 * shortened to their tail so reporters can correlate without pasting full
 * identifiers). */
function conflictDiagnosticsLines(summary: ReturnType<typeof summarizeConflicts> | null): string[] {
    const lines: string[] = ["--- compression conflict ledger ---"];
    if (!summary) {
        lines.push("(conflict summary unavailable)");
        return lines;
    }
    lines.push(`sessions with events: ${summary.sessions}`);
    lines.push(`events: ${summary.events} (active ${summary.active}, historical ${summary.historical})`);
    lines.push(`kinds: ${JSON.stringify(summary.kinds)}`);
    lines.push(`classification: sibling ${summary.sibling}, suspected ${summary.suspected}, displayOnly ${summary.displayOnly}, activeConfirmed ${summary.activeConfirmed}`);
    lines.push(`clients: ${summary.clients.length ? summary.clients.join(", ") : "(none resolved)"}`);
    if (summary.latest.length > 0) {
        lines.push("newest event per session:");
        for (const e of summary.latest.slice(0, 8)) {
            const sid = e.sessionId.length > 12 ? "…" + safeSuffix(e.sessionId, 8) : e.sessionId;
            lines.push(`  [${new Date(e.at).toISOString()}] ${sid} ${e.kind}: ${safePrefix(e.detail, 160)}`);
        }
    }
    lines.push("banner policy (#3235): only landed-unrecovered evidence alarms — recovered (intercepted+rebased) and");
    lines.push("suspected/sibling/display-only stock stay recorded but quiet; dismissal re-arms on any newer event.");
    return lines;
}

// #4649: client version lives in its User-Agent, which bili sees on each
// request. The registry (src/client-ua-registry.ts) keeps a bounded recent
// sample; publish this so a non-dsh conflict report carries its own client
// version instead of forcing `codex --version` round-trips (#4648). The values
// are raw header bytes — the sink-level redactForPublish in buildDiagnostics
// (#4427) is what makes them publish-safe, same as every other section here.
function observedUaLines(): string[] {
    const obs = recentClientUas();
    if (obs.length === 0) return ["observed client user-agents: (none recorded by this process yet)"];
    const shown = obs.slice(0, OBSERVED_UA_LINES);
    const lines = shown.map((o) => `observed client user-agents: ${o.family}: ${o.ua}`);
    if (obs.length > OBSERVED_UA_LINES) lines.push(`observed client user-agents: … ${obs.length - OBSERVED_UA_LINES} more observation(s)`);
    return lines;
}

function hostClientVersionLines(): string[] {
    return ["--- host client versions ---", ...observedUaLines()];
}

// #3611: the user's config file AS WRITTEN (not the resolved options — a
// maintainer must see what the user actually typed), secret-bearing values
// replaced before serialization; redactSecretsInText then scrubs credential
// SHAPES that survive (bearer/sk-/xai-/AIza/JWT, key=value pairs). #3811: none
// of those touch a bare endpoint HOST — providers[].upstream / route-prefix
// keys / proxy URLs are masked after serialization by maskUrlsForPublish, which
// runs unconditionally (publish boundary, ignores BILI_LOG_MASK_HOSTS) and drops
// userinfo/query/hash, so the old userinfo-only strip below is subsumed.
const SECRET_KEY_RE = /key|token|secret|password|passwd|credential|auth/i;

function maskSecretValues(node: unknown, key?: string): unknown {
    // propagate the parent key into elements: an array under a secret-named
    // key holds secrets too ({"apiKey": ["…"]} must never pass through raw)
    if (Array.isArray(node)) return node.map((v) => maskSecretValues(v, key));
    if (node !== null && typeof node === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = maskSecretValues(v, k);
        return out;
    }
    if (typeof node === "string" && key !== undefined && SECRET_KEY_RE.test(key)) return "***";
    return node;
}

function compactModelsRecord(models: Record<string, unknown>): Record<string, unknown> {
    const entries = Object.entries(models);
    if (entries.length < 4) return models;
    const bySig = new Map<string, { names: string[]; value: unknown }>();
    const order: string[] = [];
    for (const [name, cfg] of entries) {
        const sig = JSON.stringify(cfg) ?? "undefined";
        let group = bySig.get(sig);
        if (!group) {
            group = { names: [], value: cfg };
            bySig.set(sig, group);
            order.push(sig);
        }
        group.names.push(name);
    }
    const out: Record<string, unknown> = {};
    for (const sig of order) {
        const group = bySig.get(sig)!;
        if (group.names.length === 1) {
            out[group.names[0]!] = group.value;
        } else {
            const label =
                group.names.length === 2
                    ? `[2 models: ${group.names[0]}, ${group.names[1]}]`
                    : `[${group.names.length} models: ${group.names[0]}, ${group.names[1]} (+${group.names.length - 2})]`;
            out[label] = group.value;
        }
    }
    return out;
}

function compactOverlongModelsForDiagnostics(node: unknown): unknown {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return node;
    const root = node as Record<string, unknown>;
    const out: Record<string, unknown> = { ...root };
    for (const tableKey of ["providers", "routes"] as const) {
        const table = root[tableKey];
        if (table !== null && typeof table === "object" && !Array.isArray(table)) {
            const nextTable: Record<string, unknown> = {};
            for (const [k, entry] of Object.entries(table as Record<string, unknown>)) {
                if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
                    const entryObj = entry as Record<string, unknown>;
                    const models = entryObj.models;
                    if (models !== null && typeof models === "object" && !Array.isArray(models)) {
                        nextTable[k] = {
                            ...entryObj,
                            models: compactModelsRecord(models as Record<string, unknown>),
                        };
                        continue;
                    }
                }
                nextTable[k] = entry;
            }
            out[tableKey] = nextTable;
        }
    }
    if (root.models !== null && typeof root.models === "object" && !Array.isArray(root.models)) {
        out.models = compactModelsRecord(root.models as Record<string, unknown>);
    }
    return out;
}

function configSectionLines(): string[] {
    const lines: string[] = ["--- bili config (secrets masked) ---"];
    const file = configFile();
    let exists = false;
    try { exists = statSync(file).isFile(); } catch { exists = false; }
    if (!exists) {
        lines.push("(no config file)");
        return lines;
    }
    let parsed: unknown;
    try {
        const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
        parsed = parseBiliConfig(raw);
    } catch {
        parsed = undefined;
    }
    if (parsed === undefined) {
        lines.push("(config file present but unparseable JSON)");
        return lines;
    }
    let text: string;
    try {
        // #3811: redactForPublish is the outermost sink net for this section — it
        // masks every non-public endpoint host whether it appears as a VALUE
        // (upstream/proxy) or a providers-table KEY, drops userinfo/query/hash
        // (subsuming the old userinfo-only strip), AND scrubs credential shapes.
        // Always on: the blob is publish-boundary.
        const masked = maskSecretValues(parsed);
        text = redactForPublish(JSON.stringify(masked));
        if (text.length > CONFIG_SECTION_MAX_CHARS) {
            text = redactForPublish(JSON.stringify(compactOverlongModelsForDiagnostics(masked)));
        }
    } catch {
        lines.push("(config could not be serialized)");
        return lines;
    }
    if (text.length > CONFIG_SECTION_MAX_CHARS) {
        text = safePrefix(text, CONFIG_SECTION_MAX_CHARS - 1) + `… (truncated, ${text.length} chars total)`;
    }
    lines.push(text);
    return lines;
}

interface TopicContext {
    sessions: number;
    storageLogLines: string[];
    conflicts: ReturnType<typeof summarizeConflicts> | null;
    conflictLogLines: string[];
    /** Generations that could not be read; both tails are partial when set. */
    unreadableLogs: string[];
}

interface TopicDef {
    title: () => string;
    section: (ctx: TopicContext) => string[];
}

const TOPICS: Record<string, TopicDef> = {
    "storage-legacy-only": {
        title: () => `SQLite unified storage degraded to legacy-only (bili v${VERSION}, node ${process.version}, ${process.platform}-${process.arch})`,
        section: (ctx) => [
            ...(ctx.unreadableLogs.length > 0
                ? [`(INCOMPLETE: ${ctx.unreadableLogs.length} log generation(s) could not be read — the storage tail below covers only the readable ones)`]
                : []),
            ...storageDiagnosticsLines(ctx),
        ],
    },
    // #3235: the compression-conflict banner rides the same #3040 facility —
    // "copy diagnostics / report on GitHub" buttons straight on the banner.
    // #3611: the ledger section alone was not diagnosable (no client version,
    // no config, no log evidence) — the matching log signatures ride along.
    "conflict-banner": {
        title: () => `Compression conflict banner (bili v${VERSION}, node ${process.version}, ${process.platform}-${process.arch})`,
        section: (ctx) => [
            ...conflictDiagnosticsLines(ctx.conflicts),
            "--- recent conflict-related log lines ---",
            ...(ctx.unreadableLogs.length > 0
                ? [`(INCOMPLETE: ${ctx.unreadableLogs.length} log generation(s) could not be read — the tails below cover only the readable ones)`]
                : []),
            ...(ctx.conflictLogLines.length > 0
                ? ctx.conflictLogLines
                : ["(no matching lines in the current log pair)"]),
        ],
    },
};

interface DiagnosticsReport {
    blob: string;
    title: string;
    url: string;
}


// The browser may disconnect while a scan is reading a large log. Subsequent
// requests for that tail share the ongoing scan until the reader finishes.
const pendingLogTails = new Map<string, ReturnType<typeof candidateLogTails>>();
function sharedLogTails(topic: string) {
    const key = JSON.stringify([getLogPath() ?? defaultLogFile(), topic]);
    let scan = pendingLogTails.get(key);
    if (!scan) {
        scan = candidateLogTails(topic === "storage-legacy-only", topic === "conflict-banner")
            .finally(() => pendingLogTails.delete(key));
        pendingLogTails.set(key, scan);
    }
    return scan;
}

export async function buildDiagnostics(topic?: string): Promise<DiagnosticsReport> {
    const t = safePrefix(topic?.trim() ?? "", 64);
    const def = t ? TOPICS[t] : undefined;
    const needStorage = t === "storage-legacy-only";
    const needConflict = t === "conflict-banner";
    const tails = needStorage || needConflict
        ? await sharedLogTails(t)
        : { storage: [], conflict: [], unreadable: [] };
    const ctx: TopicContext = {
        sessions: safeSessionCount(),
        storageLogLines: needStorage ? storageLogTail(tails.storage) : [],
        conflicts: needConflict ? safeConflictSummary() : null,
        conflictLogLines: needConflict ? conflictLogTail(tails.conflict) : [],
        unreadableLogs: tails.unreadable,
    };
    const lines = baseLines();
    if (t && !def) lines.push(`topic: ${t} (no topic-specific section registered)`);
    if (def) lines.push(...def.section(ctx));
    lines.push(...hostClientVersionLines());
    lines.push(...configSectionLines());
    // #4427: sink-level publish net — the blob lands in a PUBLIC GitHub issue
    // body (copied verbatim AND embedded in the prefilled URL), so EVERY byte of
    // every topic passes unconditional host masking + credential scrubbing right
    // before serialization. This is the real choke point the header promises: it
    // stops relying on each topic author remembering to sanitize its own fields
    // (the storage section's raw log tail / free-form reason strings are exactly
    // what slipped through before). Idempotent over the per-section redaction
    // already applied upstream; both `blob` and the URL body derive from this one
    // string so they can never diverge.
    const blob = redactForPublish(lines.join("\n"));
    const title = def
        ? def.title()
        : `bili diagnostics report (v${VERSION}, node ${process.version}, ${process.platform}-${process.arch})`;
    const url = `${GITHUB_NEW_ISSUE_URL}?title=${encodeURIComponent(title)}&body=${encodeURIComponent(blob)}`;
    return { blob, title, url };
}


