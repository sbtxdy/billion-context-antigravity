import { readdir, readFile, rm, rmdir, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { log as loggerLog } from "./logger.js";
import { defaultCountTokens } from "acp-kernel";
import { getStore, relPathFor, type SessionStore } from "./persist.js";
import type { UnifiedGcCandidateWithSubagent } from "./storage/store-gc.js";
import { sessionsDir } from "./paths.js";
import { dropSessionForGc, peekSession } from "./session.js";
import { collectStaleOrphanAffinities, forgetAffinitySessions } from "./affinity-persist.js";
import { stateDir } from "./paths.js";
import { sweepDecompressExports } from "./decompress-export.js";
import { restoreExportDir, restoreExportDirName } from "./image-restore.js";
import { gcSettings as knobGcSettings } from "./knobs.js";
import { archivedGcMaxAgeMs as knobArchivedGcMaxAgeMs, clampArchivedGcMaxAgeHours, clampSubagentGcMaxAgeHours, subagentGcMaxAgeMs as knobSubagentGcMaxAgeMs } from "./knobs/storage-diag.js";
import { createAntigravityArchivedLookup, type AntigravityArchivedLookup } from "./antigravity-annotations.js";
import { isEphemeralSubagentSession } from "./session-title.js";
import { shouldSkipGcForBackgroundIntegrity, type GcIntegrityGateOptions } from "./storage/integrity-check.js";

/**
 * Session-file & unified SQLite garbage collection (#1082, #1180).
 * Automatic sweeps follow sessions.gc.enabled with a BILI_SESSION_GC override.
 * - Ordinary sessions use maxAgeDays and maxTokens. The optional
 *   maxAgeDaysWithBlocks tier also covers folds and oversized sessions.
 * - Automatic sweeps can expire subagents with folds on their own short
 *   schedule. Native archives can also have a shorter retention period.
 * - Dashboard safe cleanup forces a sweep with maxAgeDaysWithBlocks=null.
 *   It preserves folded and orphaned blocks across all retention tiers.
 * - Co-deletes companion CCR content stores (with surviving-twin fallback guard),
 *   image spill dirs, text export dirs, and SQLite rows + zero-ref CAS blobs.
 * - Corrupt/unreadable session or companion files are always left in place.
 */

interface GcConfig {
    enabled: boolean;
    maxAgeMs: number;
    maxAgeWithBlocksMs: number | null;
    subagentMaxAgeMs: number | null;
    archivedMaxAgeMs: number | null;
    maxTokens: number;
    intervalMs: number;
}

type GcPolicy = GcConfig & { preserveBlocks: boolean };

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Opt-in only (owner requirement #1082): unset means disabled. */
export function gcConfigFromEnv(): GcConfig {
    return { ...knobGcSettings(), subagentMaxAgeMs: knobSubagentGcMaxAgeMs(), archivedMaxAgeMs: knobArchivedGcMaxAgeMs() };
}

interface FileView {
    id: string | null;
    savedAt: number;
    contextTokens: number;
    everCompressed: boolean;
    rawInputTokens: number | null;
    isSubagent: boolean;
    /** #1180: companion content-store (#1097) footprint folded into the size gate by isGcEligible; absent = no companion */
    storedTokens?: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function formatGcAge(ageMs: number): string {
    return ageMs < 2 * DAY_MS ? `${Math.round(ageMs / HOUR_MS)}h` : `${Math.round(ageMs / DAY_MS)}d`;
}

function isRetentionEligible(
    ageMs: number,
    hasBlocks: boolean,
    rawInputTokens: number | null,
    contextTokens: number,
    storedTokens: number,
    cfg: GcPolicy,
    isSubagent = false,
    isNativeArchived = false,
): boolean {
    // The dashboard's explicit opt-out applies before either short-cycle TTL.
    if (hasBlocks && cfg.preserveBlocks) return false;
    if (isSubagent && cfg.subagentMaxAgeMs !== null) {
        return ageMs >= Math.min(cfg.maxAgeMs, cfg.subagentMaxAgeMs);
    }
    if (isNativeArchived && cfg.archivedMaxAgeMs !== null) {
        if (hasBlocks) return cfg.maxAgeWithBlocksMs !== null && ageMs >= Math.min(cfg.maxAgeWithBlocksMs, cfg.archivedMaxAgeMs);
        return ageMs >= Math.min(cfg.maxAgeMs, cfg.archivedMaxAgeMs);
    }
    if (hasBlocks) return cfg.maxAgeWithBlocksMs !== null && ageMs >= cfg.maxAgeWithBlocksMs;
    if (ageMs < cfg.maxAgeMs) return false;
    const effective = rawInputTokens !== null ? Math.max(rawInputTokens, storedTokens) : contextTokens + storedTokens;
    if (effective <= cfg.maxTokens) return true;
    return cfg.maxAgeWithBlocksMs !== null && ageMs >= Math.max(cfg.maxAgeMs, cfg.maxAgeWithBlocksMs);
}

function isUnifiedCandidateEligible(c: UnifiedGcCandidateWithSubagent, now: number, cfg: GcPolicy, archivedLookup: AntigravityArchivedLookup): "eligible" | "keep" | "unreadable" {
    const ageMs = now - c.updatedAt;
    const hasBlocks = c.blockCount > 0 || c.orphanCount > 0 || c.hasLegacyOrphans === true;
    const normalMin = hasBlocks ? (cfg.maxAgeWithBlocksMs ?? Infinity) : cfg.maxAgeMs;
    const minPossible = Math.min(normalMin, cfg.subagentMaxAgeMs ?? Infinity, !hasBlocks || cfg.maxAgeWithBlocksMs !== null ? (cfg.archivedMaxAgeMs ?? Infinity) : Infinity);
    if (ageMs < minPossible) return "keep";
    let statsObj: Record<string, unknown> | null = null;
    let metaObj: Record<string, unknown> | null = null;
    try {
        statsObj = asRecord(JSON.parse(c.statsJson));
        metaObj = asRecord(JSON.parse(c.metadataJson));
    } catch {
        return "unreadable";
    }
    if (!statsObj || !metaObj) return "unreadable";
    let sessionMetaObj: Record<string, unknown> | null = null;
    if (typeof c.metaJson === "string" && c.metaJson.trim().length > 0) {
        try { sessionMetaObj = asRecord(JSON.parse(c.metaJson)); } catch { sessionMetaObj = null; }
    }
    const isSubagent = isEphemeralSubagentSession({
        sessionId: c.sessionId,
        title: c.title,
        meta: sessionMetaObj,
        metadata: metaObj,
    });
    const ccrTokens = Math.ceil(Math.max(0, c.ccrBytes) / 4);
    return isRetentionEligible(ageMs, hasBlocks, num(metaObj.rawInputTokens), num(statsObj.contextTokens) ?? 0, ccrTokens, cfg, isSubagent, archivedLookup.isArchived(c.sessionId))
        ? "eligible"
        : "keep";
}

/** Interpret a parsed session record (v3 envelope or legacy flat, grouped-then-
 *  flat fallbacks mirroring the readers in persist.ts). Null when unusable. */
function viewFromParsed(parsed: unknown): FileView | null {
    const top = asRecord(parsed);
    if (!top) return null;
    const payload = asRecord(top.payload);
    const rec = payload ?? top;
    const savedAt = num(top.savedAt ?? rec.savedAt);
    if (savedAt === null || savedAt <= 0) return null;
    const state = asRecord(rec.state);
    if (rec.state !== undefined && state === null) return null;
    if (state?.blocks !== undefined && !Array.isArray(state.blocks)) return null;
    const blocks = Array.isArray(state?.blocks) ? (state!.blocks as unknown[]) : [];
    // Active and inactive blocks and orphaned fold contents all count as
    // compressed for retention, including the manual safe sweep.
    const blockContents = asRecord(rec.blockContents);
    if (rec.blockContents !== undefined && blockContents === null) return null;
    const everCompressed = blocks.length > 0 || (blockContents !== null && Object.keys(blockContents).length > 0);
    const stats = asRecord(rec.stats);
    if (rec.stats !== undefined && stats === null) return null;
    const metadata = asRecord(rec.metadata);
    const contextValue = stats?.contextTokens ?? rec.contextTokens;
    const rawValue = metadata?.rawInputTokens;
    if ([contextValue, rawValue].some((value) => value !== undefined && value !== null
        && (typeof value !== "number" || !Number.isFinite(value) || value < 0))) return null;
    const contextTokens = num(contextValue) ?? 0;
    const rawInputTokens = num(rawValue);
    const meta = asRecord(rec.meta);
    const title = typeof meta?.title === "string" ? meta.title
        : typeof rec.title === "string" ? rec.title
            : typeof top.title === "string" ? top.title : null;
    const id = typeof top.id === "string" ? top.id
        : typeof rec.id === "string" ? rec.id
            : null;
    const isSubagent = isEphemeralSubagentSession({ sessionId: id, title, meta, metadata, lastMessages: rec.lastMessages });
    return { id, savedAt, contextTokens, everCompressed, rawInputTokens, isSubagent };
}

/** Approximate token footprint of a parsed CCR content-store envelope
 *  (#1097): unique-content (byHash values) tokens via the kernel's CJK-aware
 *  defaultCountTokens — the same estimator rawInputTokens uses (persist.ts),
 *  so the size gate never mixes estimators (chars÷4 undercounts CJK-heavy
 *  stores up to 4×). Null when the value is not a store envelope — the
 *  caller keeps the session rather than guessing at an unknown companion. */
function contentStoreTokens(parsed: unknown): number | null {
    const rec = asRecord(parsed);
    if (!rec || rec.version !== 1) return null;
    const byHash = asRecord(rec.byHash);
    const byRef = asRecord(rec.byRef);
    if (!byHash || !byRef) return null;
    let tokens = 0;
    for (const text of Object.values(byHash)) {
        if (typeof text !== "string") return null;
        tokens += defaultCountTokens(text);
    }
    return tokens;
}

function isGcEligible(view: FileView, now: number, cfg: GcPolicy, isNativeArchived = false): boolean {
    return isRetentionEligible(now - view.savedAt, view.everCompressed, view.rawInputTokens, view.contextTokens, view.storedTokens ?? 0, cfg, view.isSubagent, isNativeArchived);
}

async function walkSessionFiles(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    const out: string[] = [];
    for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
            out.push(...(await walkSessionFiles(full)));
        } else if (e.isFile() && e.name.endsWith(".json") && !e.name.startsWith(".") && !e.name.includes(".tmp-")) {
            out.push(full);
        }
    }
    return out;
}

/** Preserve arbitrary basename suffixes, including legacy cross-namespace names.
 *  Build only when a companion needs matching, and retain disk-walk probe order. */
function sessionSuffixLookup(files: string[]): (stem: string) => string[] {
    let index: Array<{ reversed: string; file: string; order: number }> | undefined;
    const reverse = (name: string): string => name.split("").reverse().join("");
    return (stem) => {
        if (!index) {
            index = files.map((file, order) => ({ reversed: reverse(path.basename(file)), file, order }));
            index.sort((a, b) => a.reversed < b.reversed ? -1 : a.reversed > b.reversed ? 1 : 0);
        }
        const prefix = reverse(stem + ".json");
        let low = 0;
        let high = index.length;
        while (low < high) {
            const middle = low + Math.floor((high - low) / 2);
            if (index[middle].reversed < prefix) low = middle + 1;
            else high = middle;
        }
        const matches: typeof index = [];
        for (let i = low; i < index.length && index[i].reversed.startsWith(prefix); i++) matches.push(index[i]);
        matches.sort((a, b) => a.order - b.order);
        return matches.map((entry) => entry.file);
    };
}

interface GcResult {
    removed: number;
    kept: number;
    unreadable: number;
    bytesFreed: number;
    /** #1180: content-store companion files removed (co-deletions + orphan sweeps) */
    companionsRemoved: number;
    /** #1995: image-spill directories removed (co-deletions + stale-mtime sweep) */
    imgDirsRemoved: number;
    /** AC-R2-1: per-session CCR text-export directories removed (co-deletions + stale-mtime sweep) */
    textDirsRemoved: number;
    /** AC-R2-1: legacy flat retrieve/*.txt files removed by stale-mtime sweep */
    legacyRetrieveFilesRemoved: number;
    /** Decompress export files removed from `<stateDir>/retrieve/decompress/` */
    decompressFilesRemoved: number;
    /** Expired sessions removed by the SQLite-only pass. */
    unifiedRemoved: number;
    /** Orphan zero-ref CAS rows swept during unified maintenance. */
    zeroRefDeleted: number;
}

async function removeExportDirIfExists(dirPath: string): Promise<boolean> {
    try {
        const st = await stat(dirPath);
        if (!st.isDirectory()) return false;
        await rm(dirPath, { recursive: true, force: true });
        return true;
    } catch {
        return false;
    }
}

const activeGcByDir = new Map<string, Promise<GcResult>>();
const gcMutationListeners = new Set<() => void>();
let externalStorageMaintDepth = 0;

export function enterStorageMaintenanceLock(): () => void {
    externalStorageMaintDepth++;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        externalStorageMaintDepth = Math.max(0, externalStorageMaintDepth - 1);
    };
}

export function isSessionGcInProgress(dir?: string): boolean {
    return activeGcByDir.has(path.resolve(dir ?? sessionsDir()));
}

export function registerGcMutationListener(listener: () => void): () => void {
    gcMutationListeners.add(listener);
    return () => {
        gcMutationListeners.delete(listener);
    };
}

function emptyGcResult(): GcResult {
    return { removed: 0, kept: 0, unreadable: 0, bytesFreed: 0, companionsRemoved: 0, imgDirsRemoved: 0, textDirsRemoved: 0, legacyRetrieveFilesRemoved: 0, decompressFilesRemoved: 0, unifiedRemoved: 0, zeroRefDeleted: 0 };
}

interface GcRunOptions {
    dir?: string;
    store?: SessionStore;
    now?: number;
    imgRoot?: string;
    textRoot?: string;
    legacyRetrieveRoot?: string;
    decompressRoot?: string;
    forceEnabled?: boolean;
    maxAgeDays?: number;
    maxAgeDaysWithBlocks?: number | null;
    subagentMaxAgeHours?: number | null;
    archivedMaxAgeHours?: number | null;
    antigravityAnnotationsDir?: string;
    reconcileOrphanAffinities?: boolean;
    allowDuringStorageMaint?: boolean;
}

export async function gcSessionFiles(opts?: GcRunOptions & GcIntegrityGateOptions): Promise<GcResult> {
    if (opts?.forceEnabled !== true && !gcConfigFromEnv().enabled) return emptyGcResult();
    const storeForLock = opts?.store ?? getStore();
    if (opts?.allowDuringStorageMaint !== true && (externalStorageMaintDepth > 0 || storeForLock.isStorageMaintenanceInProgress?.())) {
        loggerLog("info", "[gc] skipped session sweep: storage maintenance or backup is already in progress");
        return emptyGcResult();
    }
    if (opts?.skipIfIntegrityInflight || opts?.deferWhileIntegrityInflight) {
        if (await shouldSkipGcForBackgroundIntegrity(opts)) return emptyGcResult();
    }
    if (opts?.deferWhileIntegrityInflight && !(opts.store ?? getStore()).enabled) return emptyGcResult();
    const dirKey = path.resolve(opts?.dir ?? sessionsDir());
    const existing = activeGcByDir.get(dirKey);
    if (existing) return existing;
    const isLiveDefaultDir = opts?.dir === undefined || dirKey === path.resolve(sessionsDir());
    const run = (async (): Promise<GcResult> => {
        const res = await runGcSessionFiles(opts);
        if (
            isLiveDefaultDir &&
            (
                res.removed > 0 ||
                res.unifiedRemoved > 0 ||
                res.zeroRefDeleted > 0 ||
                res.companionsRemoved > 0 ||
                res.imgDirsRemoved > 0 ||
                res.textDirsRemoved > 0 ||
                res.legacyRetrieveFilesRemoved > 0 ||
                res.decompressFilesRemoved > 0
            )
        ) {
            for (const listener of gcMutationListeners) {
                try {
                    listener();
                } catch {
                    // Best-effort cache invalidation hook.
                }
            }
        }
        return res;
    })();
    activeGcByDir.set(dirKey, run);
    try {
        return await run;
    } finally {
        if (activeGcByDir.get(dirKey) === run) {
            activeGcByDir.delete(dirKey);
        }
    }
}

async function runGcSessionFiles(opts?: GcRunOptions): Promise<GcResult> {
    const result = emptyGcResult();
    const envCfg = gcConfigFromEnv();
    // Omission keeps the automatic subagent TTL independent of the normal block tier.
    const preserveBlocks = opts?.maxAgeDaysWithBlocks === null || opts?.maxAgeDaysWithBlocks === 0;
    const maxAgeWithBlocksMs = preserveBlocks
        ? null
        : typeof opts?.maxAgeDaysWithBlocks === "number" && Number.isFinite(opts.maxAgeDaysWithBlocks) && Math.floor(opts.maxAgeDaysWithBlocks) >= 1
            ? Math.floor(opts.maxAgeDaysWithBlocks) * DAY_MS
            : envCfg.maxAgeWithBlocksMs;
    const resolveHoursOpt = (opt: number | null | undefined, fallback: number | null, clamp: (h: number) => number): number | null =>
        opt === null || (typeof opt === "number" && opt <= 0) ? null
            : typeof opt === "number" && Number.isFinite(opt) ? Math.round(clamp(opt) * HOUR_MS) : fallback;
    const subagentMaxAgeMs = resolveHoursOpt(opts?.subagentMaxAgeHours, envCfg.subagentMaxAgeMs, clampSubagentGcMaxAgeHours);
    const archivedMaxAgeMs = resolveHoursOpt(opts?.archivedMaxAgeHours, envCfg.archivedMaxAgeMs, clampArchivedGcMaxAgeHours);
    const cfg: GcPolicy = {
        ...envCfg,
        preserveBlocks,
        enabled: opts?.forceEnabled === true ? true : envCfg.enabled,
        maxAgeMs: typeof opts?.maxAgeDays === "number" && Number.isFinite(opts.maxAgeDays) && opts.maxAgeDays > 0
            ? Math.floor(opts.maxAgeDays) * DAY_MS
            : envCfg.maxAgeMs,
        maxAgeWithBlocksMs,
        subagentMaxAgeMs,
        archivedMaxAgeMs,
    };
    if (!cfg.enabled) return result;
    const store = opts?.store ?? getStore();
    if (!store.enabled) return result;
    const dir = opts?.dir ?? sessionsDir();
    const now = opts?.now ?? Date.now();
    const textRoot = opts?.textRoot ?? path.join(stateDir(), "retrieve", "text");
    const legacyRetrieveRoot = opts?.legacyRetrieveRoot ?? path.join(stateDir(), "retrieve");
    let files: string[] = [];
    const pureSqlite = store.isUnifiedAuthoritative() && typeof store.isWriterOff === "function" && store.isWriterOff();
    try {
        let shouldWalk = !pureSqlite;
        if (pureSqlite) {
            const top = await readdir(dir, { withFileTypes: true });
            shouldWalk = top.some((e) => (e.isDirectory() ? !e.name.startsWith(".") && e.name !== "backups" && e.name !== "archive" : e.name.endsWith(".json")));
        }
        if (shouldWalk) files = await walkSessionFiles(dir);
    } catch {
        // Legacy directory may be absent in pure-SQLite deployments; continue to unified sweep below.
    }
    // #1180: split sessions from CCR companions (#1097); companion path is the
    // deterministic sibling per contentStoreRelPathFor — no decode to pair them.
    const companionSuffix = ".content-store.json";
    const sessionFiles: string[] = [];
    const companions: string[] = [];
    for (const f of files) {
        if (f.endsWith(companionSuffix)) companions.push(f);
        else sessionFiles.push(f);
    }
    const matchingSessions = sessionSuffixLookup(sessionFiles);
    const deletedSessions = new Set<string>();
    const deletedSessionIds = new Set<string>();
    const coDeleted = new Set<string>();
    const fileBackedSessionIds = new Set<string>();
    const fileBackedStems = new Set<string>();
    const minFileAgeMs = Math.min(cfg.maxAgeMs, cfg.maxAgeWithBlocksMs ?? Infinity, cfg.subagentMaxAgeMs ?? Infinity, cfg.archivedMaxAgeMs ?? Infinity);
    const archivedLookup: AntigravityArchivedLookup = createAntigravityArchivedLookup({ annotationsDir: opts?.antigravityAnnotationsDir, enabled: cfg.archivedMaxAgeMs !== null });
    const pruneStaleLegacyJson = async (file: string, size: number, id: string, reason: string): Promise<void> => {
        try {
            await rm(file, { force: true });
            deletedSessions.add(file);
            fileBackedSessionIds.delete(id);
            const stem = path.basename(file, ".json");
            if (!matchingSessions(stem).some((s) => !deletedSessions.has(s))) fileBackedStems.delete(stem);
            loggerLog("info", `[gc] pruned stale legacy json ${path.relative(dir, file)} (${size} B, ${reason} ${id})`);
            const parent = path.dirname(file);
            if (parent !== dir) await rmdir(parent).catch(() => {});
        } catch { /* keep file on error */ }
    };
    for (const file of sessionFiles) {
        fileBackedStems.add(path.basename(file, ".json"));
        let st;
        try {
            st = await stat(file);
        } catch {
            continue;
        }
        if (!st.isFile() || now - st.mtimeMs < minFileAgeMs) {
            // Protect this file-backed session from being deleted by the unified
            // SQLite sweep even when its basename stem differs from session.id.
            if (st.isFile()) {
                const freshParsed = await store.readRawFile(file);
                const freshRec = asRecord(freshParsed);
                const freshPayload = freshRec ? asRecord(freshRec.payload) : null;
                const freshId =
                    (typeof freshRec?.id === "string" && freshRec.id.trim()) ||
                    (typeof freshPayload?.id === "string" && freshPayload.id.trim()) ||
                    "";
                if (freshId) fileBackedSessionIds.add(freshId);
            }
            result.kept++;
            continue;
        }
        const parsed = await store.readRawFile(file);
        const view = parsed === null ? null : viewFromParsed(parsed);
        if (!view) {
            // Even when a legacy .json file is corrupt/unreadable, try to
            // extract its session id so the SQLite sweep never deletes the
            // session behind Loop 1's back.
            const rawRec = asRecord(parsed);
            const rawPayload = rawRec ? asRecord(rawRec.payload) : null;
            let recoveredId =
                (typeof rawRec?.id === "string" && rawRec.id.trim()) ||
                (typeof rawPayload?.id === "string" && rawPayload.id.trim()) ||
                "";
            if (!recoveredId) {
                try {
                    const headText = (await readFile(file, "utf8")).slice(0, 4096);
                    const idMatch = /"id"\s*:\s*"([^"\\]+)"/.exec(headText);
                    if (idMatch?.[1]) recoveredId = idMatch[1];
                } catch { /* unreadable file */ }
            }
            if (recoveredId) fileBackedSessionIds.add(recoveredId);
            result.unreadable++;
            continue;
        }
        if (view.id !== null) fileBackedSessionIds.add(view.id);
        // #1180: measure the companion BEFORE judging "small enough" — its
        // lossless originals die with this file, so they are part of what a
        // deletion loses.
        const companion = file.slice(0, -".json".length) + companionSuffix;
        let compSt: Stats | undefined;
        let companionStatFailed = false;
        try {
            compSt = await stat(companion);
        } catch (error) {
            // Only absence proves there are no companion bytes to account
            // for. A transient failure must not turn them into orphaned data
            // that the second pass can delete after removing this session.
            companionStatFailed = (error as NodeJS.ErrnoException)?.code !== "ENOENT";
        }
        if (companionStatFailed || (compSt && !compSt.isFile())) {
            loggerLog("info", `[gc] kept session ${path.relative(dir, file)}: companion ${path.basename(companion)} cannot be inspected as a file`);
            result.kept++;
            continue;
        }
        if (compSt) {
            const stored = contentStoreTokens(await store.readRawFile(companion));
            if (stored === null) {
                // Companion present but not a recognizable store envelope —
                // cannot verify what deletion would lose. Keep both (same rule
                // as unreadable session files: never guess).
                loggerLog("info", `[gc] kept session ${path.relative(dir, file)}: companion ${path.basename(companion)} is not a recognizable content store`);
                result.kept++;
                continue;
            }
            view.storedTokens = stored;
        }
        if (!isGcEligible(view, now, cfg, archivedLookup.isArchived(view.id))) {
            result.kept++;
            continue;
        }
        let dbCandidate: UnifiedGcCandidateWithSubagent | null = null;
        if (view.id !== null && (store.isUnifiedAuthoritative() || (cfg.preserveBlocks && store.replicasAvailable()))) {
            dbCandidate = typeof store.unifiedGetGcCandidate === "function"
                ? store.unifiedGetGcCandidate(view.id)
                : null;
            if (dbCandidate === null && typeof store.unifiedIsArchived === "function" && store.unifiedIsArchived(view.id)) {
                if (typeof store.isWriterOff === "function" && store.isWriterOff() && !compSt) {
                    await pruneStaleLegacyJson(file, st.size, view.id, "kept archived sqlite tombstone");
                }
                result.kept++;
                continue;
            }
            if (dbCandidate !== null) {
                const verdict = isUnifiedCandidateEligible(dbCandidate, now, cfg, archivedLookup);
                if (verdict === "unreadable") {
                    result.unreadable++;
                    continue;
                }
                if (verdict === "keep") {
                    if (typeof store.isWriterOff === "function" && store.isWriterOff() && !compSt) {
                        await pruneStaleLegacyJson(file, st.size, view.id, "kept active sqlite session");
                    }
                    result.kept++;
                    continue;
                }
            }
        }
        if (view.id !== null) {
            if (store.hasPending(view.id)) {
                result.kept++;
                continue;
            }
            const resident = peekSession(view.id);
            if (resident) {
                const freshCutoff = Math.max(view.savedAt, dbCandidate?.updatedAt ?? 0) + 1000;
                if (resident.inFlight > 0 || resident.lastSeen > freshCutoff) {
                    result.kept++;
                    continue;
                }
                dropSessionForGc(view.id);
            }
        }
        try {
            await rm(file, { force: true });
        } catch {
            result.kept++;
            continue;
        }
        loggerLog("info", `[gc] removed ${path.relative(dir, file)} (${st.size} B, age ${formatGcAge(now - view.savedAt)}${view.isSubagent ? ", subagent" : ""}${archivedLookup.isArchived(view.id) ? ", archived" : ""})`);
        result.removed++;
        result.bytesFreed += st.size;
        deletedSessions.add(file);
        const revivedDuringRm = view.id !== null && (peekSession(view.id) !== undefined || store.hasPending(view.id));
        if (view.id !== null && store.replicasAvailable()) {
            const archived = typeof store.unifiedIsArchived === "function" && store.unifiedIsArchived(view.id);
            if (revivedDuringRm) {
                loggerLog("info", `[gc] skipped unified removal for ${view.id}: session became active during file removal`);
            } else if (archived) {
                loggerLog("info", `[gc] skipped unified removal for ${view.id}: session is archived in sqlite`);
            } else {
                store.unifiedRemoveOnly(view.id);
            }
        }
        // #1995 review ②: the image-restore spill tree
        // (<state>/retrieve/img/<sessionId>/) shares this session's lifecycle —
        // refs are per-session, so once its last file is gone the spills are
        // unreachable. Co-delete; anything this deterministic path misses (null
        // id, a pre-salt dir name from an older build) is collected by the
        // stale-mtime pass below.
        const hasSurvivingTwin = view.id !== null && matchingSessions(path.basename(relPathFor(view.id), ".json"))
            .some((candidate) => !deletedSessions.has(candidate));
        if (view.id !== null && !hasSurvivingTwin && !revivedDuringRm) {
            deletedSessionIds.add(view.id);
            try {
                const imgDir = opts?.imgRoot !== undefined
                    ? path.join(opts.imgRoot, restoreExportDirName(view.id))
                    : restoreExportDir(view.id);
                await rm(imgDir, { recursive: true, force: true });
                loggerLog("info", `[gc] removed image spills for session ${view.id}: ${path.relative(stateDir(), imgDir)}`);
                result.imgDirsRemoved++;
            } catch { /* mtime pass retries next sweep */ }
            const textDir = path.join(textRoot, restoreExportDirName(view.id));
            if (await removeExportDirIfExists(textDir)) {
                loggerLog("info", `[gc] removed text exports for session ${view.id}: ${path.relative(stateDir(), textDir)}`);
                result.textDirsRemoved++;
            }
        }
        if (compSt) {
            // Co-delete the companion so the sweep never leaves orphans. On
            // failure it surfaces as an orphan on the very next pass below.
            // Cross-namespace exception: meta fill-once can migrate a session
            // _unknown/<h>.json -> ns/host_<h>.json without cleaning the old
            // path (kernel writes never delete the previous relPath), and
            // saveContentStore only rewrites when dirty — so a moved session
            // whose store was not re-saved since the move still reads its LIVE
            // store from this stale duplicate's sibling (loadContentStore
            // probes _unknown/ when the namespaced store is absent, and stops
            // at the first EXISTING candidate). Co-deleting it here would lose
            // retrievable originals. Skip when a surviving twin shares the
            // hash stem and has no store of its own; the bytes stay referenced
            // until the twin is swept, then the orphan pass collects them.
            const stem = path.basename(file, ".json");
            let keepCompanion = false;
            for (const sf of matchingSessions(stem)) {
                if (sf === file || deletedSessions.has(sf)) continue;
                let twinHasOwnStore = false;
                try {
                    const s2 = await stat(sf.slice(0, -".json".length) + companionSuffix);
                    // Existence alone is not adoption: loadContentStore falls
                    // through to _unknown/ when the namespaced store exists but
                    // is UNREADABLE — the stale sibling stays the twin's live
                    // store. Probe the shape, not the inode.
                    twinHasOwnStore = s2.isFile() && contentStoreTokens(await store.readRawFile(sf.slice(0, -".json".length) + companionSuffix)) !== null;
                } catch { /* no sibling, or unreadable: keep — never guess */ }
                if (!twinHasOwnStore) {
                    keepCompanion = true;
                    break;
                }
            }
            if (keepCompanion) {
                loggerLog("info", `[gc] kept content store ${path.relative(dir, companion)} (${compSt.size} B): live fallback store of a surviving twin`);
            } else {
                try {
                    await rm(companion, { force: true });
                    loggerLog("info", `[gc] removed content store ${path.relative(dir, companion)} (${compSt.size} B)`);
                    result.bytesFreed += compSt.size;
                    result.companionsRemoved++;
                    coDeleted.add(companion);
                } catch { /* orphan pass retries */ }
            }
        }
        const parent = path.dirname(file);
        if (parent !== dir) await rmdir(parent).catch(() => {});
    }
    // #1180: orphaned companions — the session file is already gone (leftovers
    // from versions that deleted sessions without their stores). Unreferenced
    // payload garbage once old enough; the mtime pre-filter keeps live saves safe.
    for (const companion of companions) {
        if (coDeleted.has(companion)) continue;
        let st;
        try {
            st = await stat(companion);
        } catch {
            continue;
        }
        if (!st.isFile() || now - st.mtimeMs < cfg.maxAgeMs) {
            result.kept++;
            continue;
        }
        // Referenced when ANY surviving session file shares the hash stem —
        // namespaced `host_<hash>.json` and flat `_unknown/<hash>.json` both end
        // with `<hash>.json`, and meta fill-once can migrate a session between
        // those namespaces without cleaning the old path: sibling-only matching
        // would false-orphan (delete live store bytes) across that move.
        const stem = path.basename(companion).slice(0, -companionSuffix.length);
        let referenced = false;
        for (const sf of matchingSessions(stem)) {
            if (deletedSessions.has(sf)) continue;
            referenced = true;
            break;
        }
        if (referenced) {
            result.kept++;
            continue;
        }
        try {
            await rm(companion, { force: true });
        } catch {
            result.kept++;
            continue;
        }
        loggerLog("info", `[gc] removed orphaned content store ${path.relative(dir, companion)} (${st.size} B)`);
        // Companions count in their own field — `removed` stays "session files".
        result.companionsRemoved++;
        result.bytesFreed += st.size;
        const parent = path.dirname(companion);
        if (parent !== dir) await rmdir(parent).catch(() => {});
    }
    // #1995 review ②+③: image-spill directories orphaned by anything but the
    // co-delete above (crash between file rm and dir rm, unreadable ids, dir
    // names from before the collision-salt). mtime = last spill write; spills
    // are a pure cache — the next request re-spills whatever it needs — so an
    // age-eligible dir is safe to drop even if its session survives (expiry
    // self-heals by re-spill). Same age gate as every other artifact here.
    const imgRoot = opts?.imgRoot ?? path.join(stateDir(), "retrieve", "img");
    try {
        for (const e of await readdir(imgRoot, { withFileTypes: true })) {
            if (!e.isDirectory()) continue;
            const full = path.join(imgRoot, e.name);
            let ist;
            try {
                ist = await stat(full);
            } catch {
                continue;
            }
            if (!ist.isDirectory() || now - ist.mtimeMs < cfg.maxAgeMs) continue;
            try {
                await rm(full, { recursive: true, force: true });
            } catch {
                continue;
            }
            loggerLog("info", `[gc] removed stale image spill dir ${path.relative(stateDir(), full)}`);
            result.imgDirsRemoved++;
        }
    } catch { /* no spill tree yet — nothing to sweep */ }
    // AC-R2-1: stale per-session CCR text-export directories (<state>/retrieve/text/<dir>/).
    // Mirrors the image-spill age sweep: text exports are re-materialized on demand
    // from the session's content store, so age-eligible dirs are safe to reclaim.
    try {
        for (const e of await readdir(textRoot, { withFileTypes: true })) {
            if (!e.isDirectory()) continue;
            const full = path.join(textRoot, e.name);
            const tst = await stat(full).catch(() => null);
            if (!tst || !tst.isDirectory() || now - tst.mtimeMs < cfg.maxAgeMs) continue;
            try { await rm(full, { recursive: true, force: true }); } catch { continue; }
            loggerLog("info", `[gc] removed stale text export dir ${path.relative(stateDir(), full)}`);
            result.textDirsRemoved++;
        }
    } catch { /* no text export tree yet — nothing to sweep */ }
    // AC-R2-1: legacy flat retrieve/*.txt exports left behind by pre-isolation
    // builds. Sweep ONLY regular .txt files past maxAgeMs; never touch img/ or text/.
    try {
        for (const e of await readdir(legacyRetrieveRoot, { withFileTypes: true })) {
            if (!e.isFile() || !e.name.endsWith(".txt")) continue;
            const full = path.join(legacyRetrieveRoot, e.name);
            const fst = await stat(full).catch(() => null);
            if (!fst || !fst.isFile() || now - fst.mtimeMs < cfg.maxAgeMs) continue;
            try { await rm(full, { force: true }); } catch { continue; }
            loggerLog("info", `[gc] removed stale legacy retrieve export ${path.relative(stateDir(), full)} (${fst.size} B)`);
            result.legacyRetrieveFilesRemoved++;
            result.bytesFreed += fst.size;
        }
    } catch { /* no legacy retrieve dir yet — nothing to sweep */ }
    const decSwept = await sweepDecompressExports({ dir: opts?.decompressRoot, now, ttlMs: cfg.maxAgeMs });
    result.decompressFilesRemoved += decSwept.removed;
    result.bytesFreed += decSwept.bytesFreed;
    // Pure-SQLite safe sweep: runs ONLY when SQLite is authoritative (full/sqlite mode,
    // never shadow-only) and skips any session backed by a legacy .json file on disk so
    // Loop 1's disk safety guards (companion/mtime/unreadable checks) can never be bypassed.
    if (store.isUnifiedAuthoritative()) {
        const queryCutoffMs = now - minFileAgeMs;
        const candidates = store.unifiedListGcCandidates(queryCutoffMs) as UnifiedGcCandidateWithSubagent[];
        for (const c of candidates) {
            if (fileBackedSessionIds.has(c.sessionId) || fileBackedStems.has(c.sessionId)) {
                continue;
            }
            const verdict = isUnifiedCandidateEligible(c, now, cfg, archivedLookup);
            if (verdict === "unreadable") {
                result.unreadable++;
                continue;
            }
            if (verdict === "keep") {
                result.kept++;
                continue;
            }
            if (store.hasPending(c.sessionId)) {
                result.kept++;
                continue;
            }
            const resident = peekSession(c.sessionId);
            if (resident) {
                if (resident.inFlight > 0 || resident.lastSeen > c.updatedAt + 1000) {
                    result.kept++;
                    continue;
                }
                dropSessionForGc(c.sessionId);
            }
            const beforeStats = store.unifiedSessionStorageStats(c.sessionId);
            if (store.unifiedRemoveOnly(c.sessionId)) {
                deletedSessionIds.add(c.sessionId);
                const freed = beforeStats ? beforeStats.inlineBytes + beforeStats.casExclusiveBytes : 0;
                result.removed++;
                result.unifiedRemoved++;
                result.bytesFreed += freed;
                loggerLog("info", `[gc] removed unified session ${c.sessionId} (${freed} B, age ${formatGcAge(now - c.updatedAt)}, blocks=${c.blockCount}${c.orphanCount > 0 ? `, orphans=${c.orphanCount}` : ""}${archivedLookup.isArchived(c.sessionId) ? ", archived" : ""})`);
                const imgDir = opts?.imgRoot !== undefined
                    ? path.join(opts.imgRoot, restoreExportDirName(c.sessionId))
                    : restoreExportDir(c.sessionId);
                if (await removeExportDirIfExists(imgDir)) {
                    loggerLog("info", `[gc] removed image spills for unified session ${c.sessionId}: ${path.relative(stateDir(), imgDir)}`);
                    result.imgDirsRemoved++;
                }
                const textDir = path.join(textRoot, restoreExportDirName(c.sessionId));
                if (await removeExportDirIfExists(textDir)) {
                    loggerLog("info", `[gc] removed text exports for unified session ${c.sessionId}: ${path.relative(stateDir(), textDir)}`);
                    result.textDirsRemoved++;
                }
            }
        }
        // Always sweep aged retired large-text payloads & dangling zero-ref CAS rows,
        // even on cycles where no whole session aged out (guards live inside unifiedGc).
        const swept = store.unifiedGc({ archiveAfterDays: 0, vacuum: "incremental" });
        if (swept && swept.contentRowsDeleted > 0) {
            result.zeroRefDeleted += swept.contentRowsDeleted;
        }
        const liveUnifiedIds = (opts?.reconcileOrphanAffinities === true || opts?.store === undefined) ? store.unifiedListSessionIds() : null;
        if (liveUnifiedIds !== null) {
            const orphans = collectStaleOrphanAffinities({ orphanCutoffMs: now - cfg.maxAgeMs, liveSessionIds: new Set(liveUnifiedIds), isProtected: (id) => fileBackedSessionIds.has(id) || fileBackedStems.has(id) || peekSession(id) !== undefined });
            for (const id of orphans) deletedSessionIds.add(id);
            if (orphans.length > 0) loggerLog("info", `[gc] pruning ${orphans.length} stale orphan prefix-affinity chain(s) (age>${Math.round(cfg.maxAgeMs / DAY_MS)}d)`);
        }
    }
    if (deletedSessionIds.size > 0) {
        forgetAffinitySessions(deletedSessionIds);
        for (const id of deletedSessionIds) {
            store.forgetSessionState(id);
        }
    }
    if (result.removed > 0 || result.unreadable > 0 || result.companionsRemoved > 0 || result.imgDirsRemoved > 0 || result.textDirsRemoved > 0 || result.legacyRetrieveFilesRemoved > 0 || result.decompressFilesRemoved > 0 || result.zeroRefDeleted > 0) {
        const withBlocksNote = cfg.maxAgeWithBlocksMs !== null ? `, withBlocks>${Math.round(cfg.maxAgeWithBlocksMs / DAY_MS)}d` : "";
        const subagentNote = cfg.subagentMaxAgeMs !== null ? `, subagent>${Math.round(cfg.subagentMaxAgeMs / HOUR_MS)}h` : "";
        const archivedNote = cfg.archivedMaxAgeMs !== null ? `, archived>${Math.round(cfg.archivedMaxAgeMs / HOUR_MS)}h` : "";
        loggerLog(result.unreadable > 0 ? "warn" : "info",
            `[gc] removed ${result.removed} stale session(s) (${result.unifiedRemoved} sqlite)${result.companionsRemoved > 0 ? ` + ${result.companionsRemoved} content store file(s)` : ""}${result.imgDirsRemoved > 0 ? ` + ${result.imgDirsRemoved} image spill dir(s)` : ""}${result.textDirsRemoved > 0 ? ` + ${result.textDirsRemoved} text export dir(s)` : ""}${result.legacyRetrieveFilesRemoved > 0 ? ` + ${result.legacyRetrieveFilesRemoved} legacy retrieve file(s)` : ""}${result.decompressFilesRemoved > 0 ? ` + ${result.decompressFilesRemoved} decompress export file(s)` : ""}${result.zeroRefDeleted > 0 ? ` + ${result.zeroRefDeleted} zero-ref blob(s)` : ""} (age>${Math.round(cfg.maxAgeMs / DAY_MS)}d, ≤${cfg.maxTokens}tok${withBlocksNote}${subagentNote}${archivedNote}), freed ${(result.bytesFreed / 1024).toFixed(1)} KB${result.unreadable > 0 ? `; left ${result.unreadable} unreadable entry(ies) in place` : ""}`);
    }
    return result;
}
