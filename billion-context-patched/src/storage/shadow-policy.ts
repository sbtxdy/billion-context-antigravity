import { effectiveJsonWriterOff, resolveStorageMode } from "../knobs.js";
import { log as loggerLog } from "../logger.js";
import type { BlockView } from "../session.js";
import type { LegacySessionLike } from "./ingest.js";

// True once quick_check proved this process's index corrupt. such a boot is
// alarm-only by design (files stay put; the operator repairs/moves them by
// hand), so the #5188 demand-driven reopen must NOT keep re-scanning the same
// broken file set forever.
let integrityQuickCheckFailed = false;

export function hadIntegrityQuickCheckFailure(): boolean {
    return integrityQuickCheckFailed;
}

export function markIntegrityQuickCheckFailed(): void {
    integrityQuickCheckFailed = true;
}

/** Test seam: clear the proven-corruption latch (see integrity-check.js' own
 *  test resets for the same pattern). */
export function resetIntegrityQuickCheckLatchForTests(): void {
    integrityQuickCheckFailed = false;
}

/** The process's effective storage stance: is the SQLite index the ONLY
 *  persistent copy (the pure-sqlite stance)? True exactly when the persist
 *  constructor's jsonWriterOff switch is in force — same knobs, same
 *  precedence, so the two can never disagree: effective mode full, sqlite
 *  backend, and the envelope writer off (the pure-sqlite default or an
 *  explicit off).
 *
 *  Why it matters (owner policy 2026-11-21, the #7156 production incident):
 *  a proven-corrupt index.db in this stance has NO durable fallback behind
 *  it — the historical "loud alarm + start WITHOUT the index" contract would
 *  serve a near-empty, non-persistent JSON view and silently lose the
 *  durable history, which is WORSE than the corruption itself. In every
 *  other stance (explicit dual-write full, shadow, legacy) the envelopes
 *  remain a real recovery source and the historical contract applies.
 *
 *  Lives HERE (not in knobs.ts) because knobs.ts importing a storage module
 *  at top level flips the config/knobs/update module-evaluation order into
 *  a TDZ crash (update.ts calls knobs at top level; observed 2026-11-21). */
export function storageStancePureSqlite(
    env: NodeJS.ProcessEnv = process.env,
    fileUnified?: string,
    fileJsonWriter?: string,
): boolean {
    if (resolveStorageMode(env, fileUnified) !== "full") return false;
    return effectiveJsonWriterOff(env, fileJsonWriter, fileUnified);
}

/** Escape hatch for the pure-sqlite proven-corruption refusal:
 *  BILI_STORAGE_ALLOW_LEGACY_DEGRADE=1/true/on restores the historical
 *  alarm-and-degrade contract (start WITHOUT the index, serve the JSON path)
 *  even though the corrupt index is the only persistent copy. Explicitly
 *  dangerous — every turn served that way lands only in the non-durable
 *  view — so it is never the default and never implied by any config value. */
export function legacyDegradeAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = (env.BILI_STORAGE_ALLOW_LEGACY_DEGRADE ?? "").trim().toLowerCase();
    return raw === "1" || raw === "true" || raw === "on";
}

export interface ResidentFields {
    header: { requests: number; nextBlockId: number; activeBlockCount: number; mappedRefCount: number };
    metadata?: Record<string, unknown>;
    blockContents?: Map<string, { one: BlockView | null; full: BlockView }>;
}

/** #8210: the consecutive-ingest-failure counts at which a single loud ERROR
 *  escalation is emitted. The per-failure log line is deduped (#5140: one
 *  warn per distinct message), so a long persistence death left the host and
 *  panel blind — the field case ran 3,460 failed ingests over ~12h with the
 *  only signal being one warn. One line per threshold crossing keeps the log
 *  honest without re-spamming every save; the status wire (ingestFailures +
 *  sidecarLastError) carries the live count for the panel. */
export const INGEST_FAILURE_ESCALATION_STEPS: readonly number[] = [100, 1000, 10000, 100000];

/** #3823 + #4614: on win32 two open-time error strings are OS-level refusals,
 * not a corrupt index.db, so the generic "delete the file" recovery advice
 * misleads for that class — name the real suspects instead:
 *  - "unable to open database file" (SQLITE_CANTOPEN): antivirus/Defender
 *    holding the dir, OneDrive placeholder files, a path past MAX_PATH, or a
 *    restricted/sandboxed process (#3823 field report: a DSH-launched child at
 *    low integrity hit exactly this class on its CA bundle);
 *  - "attempt to write a readonly database" (SQLITE_READONLY family): the
 *    EXISTING index.db opened fine but the first write was refused — the
 *    #3823 mechanism surfacing differently once the file already exists
 *    (Windows integrity control / MIC No-Write-Up: a process launched at lower
 *    integrity than the file's label cannot write it; AV lock; exclusive
 *    concurrent writer). Deleting the file here is worse than useless: in
 *    unified-full mode it may hold the only copy of recent session state.
 * Empty elsewhere: every field instance of this failure domain is win32-x64
 * (#3338/#3385/#3788/#3823/#4614), and Linux/macOS causes (permissions, disk
 * full) are too varied to hint at usefully.
 * #5103: also applied to INGEST-time failures (noteIngestFailure) — the same
 * OS-refusal class surfaces after a successful open, so those warnings carry
 * this hint too. */
export function sqliteOpenFailureHint(err: string): string {
    if (process.platform !== "win32") return "";
    if (/unable to open database file/i.test(err)) {
        return " (win32: the OS refused to open the file — check the Node runtime's integrity label FIRST (icacls \"<path-to-node.exe>\"; a Low label is refused by Windows integrity control even with correct ACLs, #5154), then antivirus/Defender locking the sessions dir, OneDrive placeholder files under the profile dir, or a path over 260 chars; if the label is clean, exclude %USERPROFILE%\\.local\\share\\billion-context\\ from antivirus real-time scanning; deleting the file will not clear a lock)";
    }
    if (/attempt to write a readonly database/i.test(err)) {
        return " (win32: 'attempt to write a readonly database' on an EXISTING index.db = the file opened read-only and the first write was refused by the OS — most often Windows integrity control (a process running at Low integrity cannot write Medium-labeled files, and a DSH-spawned node.exe can itself carry a Low label, e.g. after a stray 'icacls /setintegritylevel Low' — #5154), less often antivirus/Defender or another bili/dsh process holding the files; check the PROCESS side first — run icacls on your node.exe and if it reports a Low label restore it with 'icacls <path-to-node.exe> /setintegritylevel Medium' — do NOT relabel the sessions dir Low to match (that cements the mislabel and drags every file down with it); do NOT delete the file — in unified-full mode it may hold the only copy of recent session state)";
    }
    return "";
}

/** #5627: single-line forensic form of a record() failure — the error, the
 *  failing PHASE, the session id, and the top stack frames. String(err)
 *  alone is worthless for engine-level failures (a RangeError says "Maximum
 *  call stack size exceeded" without saying WHERE); pre-fix both the warn
 *  line and stats.lastError (the panel/status carrier) discarded everything
 *  but the bare message, leaving such failures undiagnosable (#5627). Frames
 *  are trimmed so the line stays grep-able; shortenError() on the status
 *  side truncates the rest. */
export function formatShadowFailure(err: unknown, phase: string, sessionId: string | undefined): string {
    const detail = `${String(err)} | phase=${phase} | session=${sessionId ?? "-"}`;
    const stack = err instanceof Error ? err.stack : undefined;
    if (typeof stack !== "string") return cap(detail);
    const frames = stack
        .split("\n")
        .slice(1, 7)
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .map((f) => (f.length > 96 ? `${f.slice(0, 96)}…` : f))
        .join(" <- ");
    return frames.length > 0 ? cap(`${detail} | ${frames}`) : cap(detail);
}

function cap(s: string): string {
    return s.length > 700 ? `${s.slice(0, 697)}...` : s;
}

export interface ShadowStats {
    ingests: number;
    deltaIngests: number;
    /** #3133: sampled read-back verifications RUN (verifyOk + verifyDrift
     *  ≤ this). Sampling, not removal — drift stays observable. */
    verifySamples: number;
    verifyOk: number;
    verifyDrift: number;
    imports: number;
    /** Retained on the status wire for panel compatibility. Never set to true
     *  anymore — the self-disable breaker was removed (2026-10-30 owner policy:
     *  index writes are never abandoned). Always false. */
    disabled: boolean;
    lastError: string | null;
    /** #3818: records skipped from the mirror because they carry orphan
     * blockContents (ids with no state.blocks entry) — hand-built archives
     * and web seeds; the JSON envelope remains the serving copy. */
    orphanSkips: number;
}

/**
 * #3818: true when blockContents carries ids that no state.blocks entry
 * claims. The unified ingest only materializes block rows for
 * state.blocks entries, so such records cannot round-trip through viewFor
 * without losing the orphans — they must keep serving from their JSON
 * envelope. Real kernel sessions never trip this (state.blocks retains
 * consumed blocks); hand-built archives and web seeds can.
 */
export function orphanContents(legacy: LegacySessionLike): boolean {
    if (legacy.blockContents.size === 0) return false;
    const known = new Set<string>();
    for (const block of legacy.state.blocks) known.add(block.blockId);
    for (const id of legacy.blockContents.keys()) {
        if (!known.has(id)) return true;
    }
    return false;
}

/** #4390: tail/pluginSnapshot pointers whose backing row is gone used to be
 *  silently dropped — the view shrank with no trace (legacy tail 缺行静默
 *  缩水). Make it loud: every load path reports the gap count. */
export function warnTailGaps(id: string, view: { tailGaps?: number }): void {
    if ((view.tailGaps ?? 0) > 0) {
        loggerLog("warn", `[storage] ${view.tailGaps} tail pointer(s) for ${id} reference missing rows — view is shorter than the recorded tail (#4390)`);
    }
}
