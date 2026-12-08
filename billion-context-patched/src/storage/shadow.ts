/**
 * Unified-storage sidecar (#2671).
 *
 * Selections via BILI_STORAGE_UNIFIED / storage.unified:
 *   - absent or `sqlite` (the DEFAULT since #6480, "pure-sqlite"): the
 *     drop-in replacement. Reads go unified-first with organic import (a
 *     session the index has not seen is imported from its legacy file on
 *     first load) and legacy fallback on any miss, and the JSON envelope
 *     WRITER defaults off — index.db is the only persistent copy (restore
 *     dual-write with storage.jsonWriter=on).
 *   - `full`: the historical #3818 posture — the same unified-first
 *     machinery, but the JSON envelope writer defaults ON (dual-write;
 *     rollback = unset the knob).
 *   - `1`/`true`/`shadow` (Phase 1): double-write dry-run. Every session
 *     record the legacy SessionStore commits is ALSO ingested into
 *     <sessionsDir>/index.db, and the reconstructed view is digest-checked
 *     against what the legacy loader (buildSession) would serve after a
 *     restart. Any drift is logged as an error — that is the entire point:
 *     the unified layer must replay legacy bytes exactly, and production
 *     traffic becomes the migration test corpus. The JSON envelope stays
 *     the sole source of truth at this level.
 *   - `legacy`: the one-line escape hatch — no sidecar at all.
 *
 * Failure policy: sidecar problems must NEVER break the legacy write path.
 * All work is try/catch'd. The sidecar NEVER gives up on index writes
 * (2026-10-30 owner policy): an ingest failure is recorded loudly — one warn
 * per DISTINCT error message, so a stuck failure mode does not spam every
 * turn's log line — and every subsequent save retries the index write as
 * usual. No self-disable / circuit breaker exists anymore; the JSON envelope
 * remains the recovery source either way.
 */

import { log as loggerLog } from "../logger.js";
import { planIngest, planIngestDelta, planIngestReanchor, LegacyViewBuilder, appendBlockContents, mergeOrphanBlockContents, type LegacySessionLike } from "./ingest.ts";
import type { BlockView } from "../session.js";
import { effectiveJsonWriterOff, resolveStorageMode, resolveStorageWalJournalSizeLimit, unifiedSelectionIsSqlite, type StorageMode } from "../knobs.js";
import { UnifiedStore, StorageIntegrityError, type CheckpointRow, type SessionSummaryRow, type WebSummaryRow } from "./store.ts";
import path from "node:path";
import { sqliteCorruptionDetail } from "./sqlite-errors.ts";
import { recordSidecarInstance, recordSidecarOpenFailure } from "./runtime-status.ts";
import type { MessageRow, MessageRefContentRow, MessageIdContentRow } from "./store.js";
import type { CoreMessage, MessageContentStore } from "acp-kernel";

// True once quick_check proved this process's index corrupt. such a boot is
// alarm-only by design (files stay put; the operator repairs/moves them by
// hand), so the #5188 demand-driven reopen must NOT keep re-scanning the same
// broken file set forever.
let integrityQuickCheckFailed = false;
export function hadIntegrityQuickCheckFailure(): boolean {
    return integrityQuickCheckFailed;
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

/** Proven-corruption policy gate (owner policy 2026-11-21, #7156 incident).
 *  Shared by both proven-corruption branches of maybeOpen: it always latches
 *  the process verdict and records the boot failure (the status surface),
 *  then decides the outcome by storage stance:
 *   - PURE-SQLITE stance (envelopes are not a durable copy) and the escape
 *     hatch is NOT set → THROW the refusal: boot exits, data stays exactly
 *     where it is, operator fixes the files by hand (or sets the escape
 *     hatch). This stance historically degraded, which served a near-empty
 *     non-persistent JSON view over the only durable copy — strictly worse
 *     than refusing.
 *   - every other stance (explicit dual-write full, shadow, legacy) → fall
 *     through; the caller keeps the historical 2026-10-30 contract (loud
 *     alarm + start WITHOUT the index). */
function applyProvenCorruptionPolicy(
    dir: string,
    env: NodeJS.ProcessEnv,
    fileUnified: string | undefined,
    fileJsonWriter: string | undefined,
    detail: string,
    err: unknown,
): void {
    recordSidecarOpenFailure(detail);
    integrityQuickCheckFailed = true; // proven-corrupt: operator hand-fix only — no in-process auto-retry
    if (!storageStancePureSqlite(env, fileUnified, fileJsonWriter) || legacyDegradeAllowed(env)) return;
    // Over-record so the status wire carries the REFUSAL, not the historical
    // degrade wording (degradeReason() branches on this prefix).
    recordSidecarOpenFailure(`REFUSING TO START (pure-sqlite stance): ${detail}`);
    loggerLog(
        "error",
        `[storage] REFUSING TO START — the SQLite index (${path.join(dir, "index.db")}) is PROVEN CORRUPT (${detail}) and this process runs in the PURE-SQLITE stance, so the JSON envelopes are NOT a durable copy of your sessions — degrading to them would serve a near-empty, non-persistent view while your only durable history sits in the corrupt index. Refusing beats losing (2026-11-21 owner policy, #7156 incident). Fix it by hand: 1) back up ${path.join(dir, "index.db")}{,-wal,-shm}; 2) MOVE those files aside; 3) start again — the fresh index re-imports the JSON envelopes written since; 4) restore/recover what the backup can give (sqlite3 .recover is your friend). Set BILI_STORAGE_ALLOW_LEGACY_DEGRADE=1 only if you consciously accept serving the near-empty legacy view instead.`,
    );
    throw err;
}

/** Bound transient CAS strings during normal cold loads, not the retained history. */
const VIEW_READ_BATCH_SIZE = 32;

interface ResidentFields {
    header: { requests: number; nextBlockId: number; activeBlockCount: number; mappedRefCount: number };
    metadata?: Record<string, unknown>;
    blockContents?: Map<string, { one: BlockView | null; full: BlockView }>;
}

const SLOW_INGEST_WARN_MS = 500;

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

// Canonical home for StorageMode/resolveStorageMode is src/knobs.ts (env-var
// discipline, #2030); re-exported here for the storage-layer importers.
export { resolveStorageMode, type StorageMode } from "../knobs.ts";

interface ShadowStats {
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

export class UnifiedShadow {
    readonly mode: StorageMode;
    readonly stats: ShadowStats = { ingests: 0, deltaIngests: 0, verifySamples: 0, verifyOk: 0, verifyDrift: 0, imports: 0, disabled: false, lastError: null, orphanSkips: 0 };
    private readonly sync: UnifiedStore;
    private closed = false;
    private readonly legacyLoad: (record: unknown) => LegacySessionLike | null;
    private readonly dbPath: string;
    private consecutiveFailures = 0;
    private lastWarnKey: string | null = null;

    private constructor(mode: StorageMode, store: UnifiedStore, legacyLoad: (record: unknown) => LegacySessionLike | null, dbPath: string) {
        this.mode = mode;
        this.sync = store;
        this.legacyLoad = legacyLoad;
        this.dbPath = dbPath;
    }

    /** #5103 / 2026-10-30 owner policy (never abandon index writes): record
     *  every ingest failure with the file named — but the SAME error message
     *  warns once (a permanently broken index must not add a log line to
     *  every turn), while any NEW message warns immediately.
     *  Nothing is ever disabled; the next save retries the write
     *  unconditionally.
     *  #5627: the recorded detail names the failing PHASE + SESSION + top
     *  stack frames (formatShadowFailure) — an engine verdict like
     *  "RangeError: Maximum call stack size exceeded" names nothing on its
     *  own. The dedup key stays the MESSAGE (the #5140 pin: one warn per
     *  distinct message), and the enrichment makes that key honest: the
     *  serializer re-throw names the offending row (#5627), so distinct
     *  victims carry distinct messages and each still gets its ONE warning,
     *  while shared-root-cause failures (one SQLITE_BUSY across many
     *  sessions) stay a single line. stats.lastError always carries the
     *  LATEST failure's full detail regardless of dedup. */
    private noteIngestFailure(err: unknown, phase: string, sessionId?: string): void {
        const detail = formatShadowFailure(err, phase, sessionId);
        this.consecutiveFailures += 1;
        this.stats.lastError = detail;
        const key = String(err);
        if (key !== this.lastWarnKey) {
            this.lastWarnKey = key;
            loggerLog("warn", `[storage] unified sidecar ${this.dbPath ?? "backend"} failed to ingest (${this.consecutiveFailures} in a row; ${detail})${sqliteOpenFailureHint(String(err))} — the index write will be RETRIED on every subsequent save until it succeeds again (no self-disable; the JSON envelope keeps serving meanwhile)`);
        }
        // #7156 (2026-11-21): open no longer writes — with the per-session
        // watermark prime, the FIRST write of a process happens at its first
        // ingest. If that write hits proven corruption before the integrity
        // verdict has landed (large store: async quick_check in flight, or a
        // cached .chk verdict skipped the rescan), say so LOUDLY and trip the
        // latch so the status surface shows the proven-corrupt state; the
        // save itself falls back to the envelope as usual (the warn above).
        const corruption = sqliteCorruptionDetail(err);
        if (corruption !== null) {
            integrityQuickCheckFailed = true;
            loggerLog("error", `[storage] index.db FAILED at an ingest write (${corruption}) — the integrity check has not run/landed yet (large store / cached verdict), so the corruption surfaced here instead of at quick_check. No file moved, no copy, no automatic rebuild (2026-10-30 owner policy): back up ${this.dbPath ?? "index.db"}{,-wal,-shm}, then MOVE those files aside by hand and start again (#7156)`);
        }
        // #8210: the per-failure lines above are deduped (#5140) — a 12-hour
        // persistence death (3,460 failed ingests in the field) left the host
        // and panel blind because nothing RE-escalated. Cross a threshold and
        // emit one clear ERROR so the streak is unmistakable in the log; the
        // status wire (ingestFailures + sidecarLastError) carries the same
        // fact for the panel. One line per threshold, not per failure.
        if (INGEST_FAILURE_ESCALATION_STEPS.includes(this.consecutiveFailures)) {
            loggerLog("error", `[storage] ${this.consecutiveFailures} CONSECUTIVE ingest failures on ${this.dbPath ?? "backend"} — persistence has been failing every save since the first one; the JSON envelope keeps serving but NOTHING new is being durably written. Check the panel's storage section (ingestFailures) and the first failure above for the cause.`);
        }
    }

    /** #8210: the current consecutive-ingest-failure streak, exposed for the
     *  status wire. The per-failure log line is deduped (#5140) so a 12-hour
     *  persistence death left the panel/host blind; the streak + latest error
     *  on the wire is what makes "persistence is dead" visible without
     *  re-reading the log. Resets to 0 on the next successful ingest. */
    get ingestFailures(): number {
        return this.consecutiveFailures;
    }

    get engineInfo(): { name: string; source: string } {
        return { name: this.sync.engine, source: this.sync.engineSource };
    }

    static maybeOpen(
        dir: string,
        env: NodeJS.ProcessEnv = process.env,
        legacyLoad?: (record: unknown) => LegacySessionLike | null,
        fileUnified?: string,
        fileWalLimit?: number,
        fileJsonWriter?: string,
    ): UnifiedShadow | null {
        const mode = resolveStorageMode(env, fileUnified);
        if (mode === "legacy") return null;
        const walLimit = resolveStorageWalJournalSizeLimit(env, fileWalLimit);
        let store: UnifiedStore;
        try {
            try {
            store = UnifiedStore.open(`${dir}/index.db`, undefined, {
                walJournalSizeLimitBytes: walLimit,
            });
            } catch (err) {
                // #4175: anything else throwing StorageIntegrityError means quick_check
                // proved the file set corrupt — handled below WITHOUT moving any file
                // (#4626-era owner decision, 2026-10-30).
                if (!(err instanceof StorageIntegrityError)) throw err;
                // #4626-era owner decision chain — FINAL form (2026-10-30):
                // quick_check PROVED this file set corrupt. Nothing moves,
                // nothing is copied, nothing is rebuilt automatically
                // (auto-recovery from the JSON envelopes was withdrawn too:
                // with BILI_STORAGE_JSON_WRITER=off the index is the sole
                // durable copy), and bili STARTS ANYWAY, serving from the
                // envelopes — with a loud alarm naming the manual fix.
                // writerOffActive() sees no sidecar, so even a jsonWriter=off
                // operator keeps persisting every turn to the envelopes; no
                // turn ever lands somewhere unsafe — UNLESS the process is in
                // the pure-sqlite stance, where the envelopes are NOT a
                // durable copy: that case no longer degrades, it refuses (the
                // 2026-11-21 layer below). The corrupt set stays
                // EXACTLY in place: an operator repairs it or moves it aside
                // by hand (back up first) and the next start picks up a fresh
                // index that re-imports the envelopes. Transient open
                // failures below are a different category ("environment
                // broken", not "data proven bad") and still refuse.
                // Owner policy 2026-11-21 layer (on top of the 2026-10-30
                // degrade contract): in the PURE-SQLITE stance the envelopes
                // are not a durable copy, so this branch THROWS the refusal
                // (boot exits) unless BILI_STORAGE_ALLOW_LEGACY_DEGRADE is
                // set; every other stance falls through to the historical
                // alarm + return null below.
                applyProvenCorruptionPolicy(dir, env, fileUnified, fileJsonWriter, `integrity quick_check failed: ${err.detail}`, err);
                loggerLog(
                    "error",
                    `[storage] index.db FAILED its integrity quick_check (${err.detail}) — starting WITHOUT the index (no file moved, no copy, no automatic rebuild; 2026-10-30 owner policy): back up ${path.join(dir, "index.db")}{,-wal,-shm}, then MOVE those files aside by hand and start again — the fresh index re-imports the JSON envelopes (#4175/#4626/#4816)`,
                );
                return null;
            }
            // #3285 (2026-11-21 per-session rework): watermark trust no longer
            // gets a global open-time reset — it would make OPEN a write and
            // touch every session (the #7156 first-write hazard). Each
            // session's foreign watermark is dropped lazily on this process's
            // first touch of it, right before the watermark is read (below).
        } catch (err) {
            // The inner gate's refusal throw (or any StorageIntegrityError the
            // inner catch let through) re-enters THIS catch — it is already
            // fully handled (latched, recorded, logged); re-throw untouched
            // instead of double-processing it as a first-post-open-write
            // failure (that path only ever sees raw driver errors).
            if (err instanceof StorageIntegrityError) throw err;
            const errStr = String(err);
            // #7156: corruption-shaped failures CAN reach here. When the
            // integrity check did not run synchronously — a store over the
            // 512 MiB sync threshold checks in the background, or a poisoned
            // .chk verdict cache skipped the rescan (see the close-time gate
            // in store.ts) — the corruption surfaces at the FIRST post-open
            // write (an open-path write: migration/DDL) instead of at quick_check.
            // Classify it exactly like the inner catch: proven-corrupt →
            // start WITHOUT the index, files left in place, loud alarm naming
            // the manual fix (2026-10-30 owner policy).
            const corruptionDetail = sqliteCorruptionDetail(err);
            if (corruptionDetail !== null) {
                // The opened handle is abandoned (GC releases it) rather than
                // close()'d: close() would run the close-time integrity-cache
                // refresh, and a runtime corruption finding must NOT write the
                // verdict cache (owner policy 2026-10-30: runtime findings are
                // alarm-only, no cache write — writing "ok" here would re-stamp
                // the poisoned verdict). The operator moves the files aside by
                // hand, so the uncheckpointed -wal state is moot.
                // Same 2026-11-21 layer as the quick_check branch: pure-sqlite
                // stance THROWS the refusal here too (the corruption surfaced
                // at the first post-open write instead of at quick_check —
                // large store / cached verdict); every other stance keeps the
                // historical alarm + return null below.
                applyProvenCorruptionPolicy(dir, env, fileUnified, fileJsonWriter, `first post-open write failed: ${corruptionDetail}`, err);
                loggerLog(
                    "error",
                    `[storage] index.db FAILED at an open-path write (${corruptionDetail}) — the integrity check did not run synchronously (large store / cached verdict), so the corruption surfaced here instead of at quick_check. Starting WITHOUT the index (no file moved, no copy, no automatic rebuild; 2026-10-30 owner policy): back up ${path.join(dir, "index.db")}{,-wal,-shm}, then MOVE those files aside by hand and start again — the fresh index re-imports the JSON envelopes (#7156/#4175/#4626)`,
                );
                recordSidecarOpenFailure(`open-path write failed: ${corruptionDetail}`);
                integrityQuickCheckFailed = true; // proven-corrupt: operator hand-fix only — no in-process auto-retry
                return null;
            }
            // Deleting the index cannot fix a no-engine failure (the engine is
            // missing from the process, not from the file), so the deletion
            // hint below must not be offered for those shapes.
            // #4626-era owner decision chain (2026-10-30): every OTHER
            // sidecar-open failure REFUSES TO START instead of degrading —
            // a boot that silently falls back to legacy JSON is exactly the
            // "degraded mode" that policy forbids. The hint below names the
            // two manual moves for the shapes that CAN be fixed by hand, and
            // the loud log line carries the file path + the exact reason.
            const hint = sqliteOpenFailureHint(errStr);
            const tail = /no SQLite engine available/i.test(errStr)
                ? ""
                : hint !== "" ? `; ${hint}` : "; check file/OS state (CANTOPEN/readonly) or move index.db{,-wal,-shm} aside after backing up to force a fresh rebuild";
            loggerLog(
                "error",
                `[storage] unified sidecar failed to open ${dir}/index.db (${errStr}) — REFUSING TO START (owner policy 2026-10-30: NO degradation in any case — fix the environment or set BILI_STORAGE_UNIFIED=legacy explicitly to serve JSON-only${tail})`,
            );
            recordSidecarOpenFailure(errStr);
            throw err;
        }
        const shadow = new UnifiedShadow(mode, store, legacyLoad ?? (() => null), path.join(dir, "index.db"));
        recordSidecarInstance(shadow);
        const engineTag = ` [engine: ${store.engine}/${store.engineSource}]`;
        const walTag = ` [wal-cap: ${walLimit}]`;
        // #7408: the FULL-mode line must state the ACTUAL writer state and
        // selection — the pre-#6480 wording ("legacy files keep being
        // written — unset the knob to roll back") is false under the
        // pure-sqlite default (no knob set, envelopes NOT written) and
        // contradicted the accurate jsonWriter-off line printed by persist.
        // At this point mode is full and the backend is sqlite, so
        // effectiveJsonWriterOff equals the jsonWriterOff persist.ts computes
        // for save decisions.
        const sqliteSelection = unifiedSelectionIsSqlite(env, fileUnified);
        const selection = sqliteSelection
            ? "pure-sqlite selection (storage.unified absent or =sqlite)"
            : "storage.unified=full or BILI_STORAGE_UNIFIED=full";
        const writerOff = effectiveJsonWriterOff(env, fileJsonWriter, fileUnified);
        loggerLog(
            "info",
            mode === "full"
                ? writerOff
                    ? `[storage] unified FULL mode ENABLED (${selection}): index.db is the load path AND the only persistent copy — JSON envelopes are not written; restore dual-write with storage.jsonWriter=on${engineTag}${walTag}`
                    : `[storage] unified FULL mode ENABLED (${selection}): index.db is the load path (unified-first, legacy fallback); legacy files keep being written — ${sqliteSelection ? "remove the explicit storage.jsonWriter=on to return to the pure-sqlite default" : "unset the knob to roll back"}${engineTag}${walTag}`
                : `[storage] unified shadow mode ENABLED (storage.unified=shadow or BILI_STORAGE_UNIFIED): every session write is double-ingested into index.db and digest-reconciled${engineTag}${walTag}`,
        );
        return shadow;
    }

    /** True when reads should go unified-first (full mode). A failing sidecar
     *  still serves reads through the drift/lag guards (loadSync watermark +
     *  #4323 richer-view pick), so ingest health is not part of this gate. */
    get readsUnified(): boolean {
        return this.mode === "full";
    }

    // engine/engineSource introspection lives in engineInfo (sqlite-only
    // diagnostics widened for network backends); runtime-status reads that.

    /** Ingest + verify one committed record. Never throws.
     *
     *  `rawTail` (#2960 ⑤): the live in-memory conversation tail when the
     *  caller has one. The envelope persists only a pruned+truncated view of
     *  it (boundedFoldedSnapshot) — the unified store is supposed to hold the
     *  message log authoritatively, so the ingest uses the raw tail whenever
     *  available; both digest legs go through the same override, so parity
     *  accounting stays honest. */
    record(
        record: unknown,
        rawTail?: { lastMessages: CoreMessage[]; lastMessagesFolded?: boolean },
        liveCcr?: MessageContentStore,
        opts?: { deferWalCheckpoint?: boolean },
    ): boolean {
        // #5627: which stage is running — the failure forensics must name
        // the operation that died, not just the engine's one-line verdict.
        let phase = "legacy-load";
        let sessionId: string | undefined;
        try {
            const loaded = this.legacyLoad(record);
            if (!loaded) return false;
            sessionId = loaded.id;
            // #4216/#4242: the reap shape (blockContents without their
            // state.blocks entries) is now REPRESENTABLE — planIngest
            // journals the orphan contents into sessions.orphans_json and
            // the store merges it in the same transaction, while the blocks
            // stale-sweep drops the reaped rows. The old early-return here
            // froze every subsequent save for such sessions (rows stuck at
            // hours-old state, #4216). Normal ingest for everyone.
            let legacy = loaded;
            let hasRawTail = false;
            if (rawTail && rawTail.lastMessages.length > 0) {
                hasRawTail = true;
                legacy = { ...legacy, lastMessages: rawTail.lastMessages, lastMessagesFolded: rawTail.lastMessagesFolded === true };
            }
            // #2960 ③: the live kernel content store when the caller has one
            // materialized — the envelope only serializes it for fork-receipt
            // sessions, so without this override the unified ccr mirror would
            // stay empty for every plain compressed session. Both digest legs
            // flow through the same override.
            if (liveCcr) legacy = { ...legacy, contentStore: liveCcr };
            // #3133 watermark: pay the full O(log) ingest only when the
            // trusted-prefix probe cannot vouch for the stored prefix —
            // steady-state saves stringify+hash+INSERT just the NEW tail.
            // Any doubt (no watermark, foreign edit, tail shorter than the
            // watermark, snapshot-bearing session) falls back to the exact
            // full path below; the delta itself re-verifies the boundary
            // inside the ingest transaction, so a racing writer degrades to
            // a full ingest, never a corrupt one.
            // #5744: wall-clock guard on the ingest itself — message count is
            // a bad proxy (one reporter session: 0.8s and 14.5s saves at the
            // SAME ~3k msgs). Names the path so a spike is attributable
            // (delta fast path vs full fallback) without a profiler.
            const tIngestStart = performance.now();
            let ingestPath = "delta";
            phase = "ingest-delta";
            // #5677: while drift-latched the sampled digest has PROVEN the
            // stored view diverges from the live one — vouching for a trusted
            // prefix is exactly the trust that sample just voided. A host that
            // re-writes history slots below the watermark on every save (the
            // #4614 producer class) makes the delta path re-diverge within ≤
            // VERIFY_EVERY_INGESTS saves of each heal, so the samples drift in
            // a row, the streak escalates and the envelope freezes — the
            // chronic ESCALATED→FROZEN loop reported in #5677. Forcing the
            // exact full path for every latched save keeps both legs
            // same-generation at sample time: the next sample passes, the
            // latch releases, the delta resumes. Bounded cost (full ingest per
            // save) paid only by sessions whose views are already proven
            // divergent; healthy sessions never see it.
            const deferWalCheckpoint = opts?.deferWalCheckpoint === true;
            const deltaApplied = this.ingestDelta(legacy, hasRawTail, deferWalCheckpoint);
            if (!deltaApplied) {
                ingestPath = "full";
                phase = "plan-ingest";
                const plan = planIngest(legacy);
                phase = "ingest-session";
                this.sync.ingestSession(plan, undefined, { completeLog: hasRawTail, deferWalCheckpoint });
            }
            this.stats.ingests++;
            const ingestMs = Math.round(performance.now() - tIngestStart);
            if (ingestMs > SLOW_INGEST_WARN_MS) {
                const walSuffix = this.sync.walDiagnosticsSuffix() ?? "";
                loggerLog("warn", `[storage] slow-ingest: ${legacy.id} path=${ingestPath} took=${ingestMs}ms${walSuffix} — synchronous per-save storage work is starving the event loop (#5744); path=full means the delta fast path fell back (watermark missing/cleared or tail shape changed)`);
            }
            this.consecutiveFailures = 0;
            return true;
        } catch (err) {
            this.noteIngestFailure(err, phase, sessionId);
            return false;
        }
    }

    /** #3133 delta ingest attempt for one record's legacy view — returns
     *  true when the O(new-messages) fast path committed. Every doubt
     *  routes to `false` (→ the caller's full ingest); failures here must
     *  never throw into record(), whose catch counts toward disabling the
     *  shadow — a watermark hiccup is not a storage health problem. */
    private ingestDelta(legacy: LegacySessionLike, hasRawTail: boolean, deferWalCheckpoint = false): boolean {
        if (this.sync === null) return false;
        try {
            // #3285 (2026-11-21 per-session): prime THIS session's trust
            // before reading the watermark — a foreign-set watermark
            // (previous process) must not vouch for its rows; own watermarks
            // stay trusted (idempotent, no second write).
            this.sync.primeIngestTrust(legacy.id);
            const mark = this.sync.ingestWatermark(legacy.id);
            if (!mark) return false;
            // The pre-transaction probe is an optimization (skip building a
            // doomed plan); ingestSession re-verifies the boundary inside
            // BEGIN IMMEDIATE, which is the authoritative check.
            const boundary = this.sync.probeIngestBoundary(legacy.id, mark.seq);
            if (!boundary) return false;
            // #3919: the head slot of the trusted prefix rides the same
            // positional assumption as every slot below the boundary — probe
            // its stored identity too so prefix rewrites fail the delta NOW
            // instead of waiting for the sampled verify. trustedLen === 1:
            // the head IS the boundary slot, already probed above. A MISSING
            // row means a dangling pointer — refuse, never trust.
            let head: { msgId: string } | undefined;
            if (mark.tailSeqs.length > 1) {
                const headMsgId = this.sync.headRowMsgId(legacy.id, mark.tailSeqs[0]);
                if (headMsgId === null) return false;
                head = { msgId: headMsgId };
            }
            const plan = planIngestDelta(legacy, mark.seq, mark.tailSeqs, { msgId: boundary.msgId, contentHash: boundary.contentHash }, hasRawTail, head);
            if (plan) {
                const applied = this.sync.ingestSession(plan, {
                    trustedSeq: mark.seq,
                    boundaryMsgId: boundary.msgId,
                    boundaryHash: boundary.contentHash,
                    trustedTailSeqs: mark.tailSeqs,
                }, deferWalCheckpoint ? { deferWalCheckpoint: true } : undefined);
                if (applied) this.stats.deltaIngests++;
                return applied;
            }
            // #7474 window re-anchor: envelope (folded-render) shapes that
            // violate strict-append — the pf-window lane's sliding tail
            // window — resolve per-row by indexed identity instead of the
            // O(all rows) full remap. Raw lineage never enters (its delta
            // gates stay authoritative there); any in-txn doubt returns the
            // caller to the exact full path.
            if (!hasRawTail) {
                const rp = planIngestReanchor(legacy);
                if (rp) {
                    const applied = this.sync.ingestSession(
                        rp,
                        undefined,
                        deferWalCheckpoint ? { deferWalCheckpoint: true } : undefined,
                        { trustedTailSeqs: mark.tailSeqs },
                    );
                    if (applied) this.stats.deltaIngests++;
                    return applied;
                }
            }
            return false;
        } catch {
            return false;
        }
    }

    /** True when the session holds an archived tombstone in SQLite, so cold
     *  loads never silently revive it from a stale legacy .json file. */
    isArchived(id: string): boolean {
        const store = this.sync;
        if (store === null) return false;
        try {
            return store.getSessionRow(id)?.status === "archived";
        } catch {
            return false;
        }
    }

    /** Loads the unified view of one session (full mode read path).
     *  Returns null on miss — the caller falls back to the legacy file. */
    viewFor(id: string): LegacySessionLike | null {
        const store = this.sync;
        if (store === null) return null;
        try {
            const unified = store.readSnapshot(() => {
                const sessionRow = store.getSessionRow(id);
                if (!sessionRow || sessionRow.status === "archived") return null;
                const builder = new LegacyViewBuilder(sessionRow, store.getRefs(id), store.getDeadRefs(id));
                for (let offset = 0; ; offset += VIEW_READ_BATCH_SIZE) {
                    const blocks = store.getBlocks(id, { limit: VIEW_READ_BATCH_SIZE, offset });
                    builder.addBlocks(blocks);
                    if (blocks.length < VIEW_READ_BATCH_SIZE) break;
                }
                for (let offset = 0; offset < builder.messageSeqs.length; offset += VIEW_READ_BATCH_SIZE) {
                    builder.addMessages(store.getMessages(id, { seqs: builder.messageSeqs.slice(offset, offset + VIEW_READ_BATCH_SIZE) }));
                }
                // #6785 step 6: slim ccr envelopes hydrate from the CAS-backed
                // ledger; full legacy envelopes ignore these rows.
                builder.addCcrEntries(store.getCcrEntries(id));
                // #6785 step 7: the orphan journal now lives in orphan_blocks;
                // getOrphanViews also unions any legacy column entries.
                builder.addOrphanViews(store.getOrphanViews(id) ?? {});
                builder.addStateFields(store.getStateFields(id) ?? {});
                // The builder preserves every MERGE_STATE_FIELDS key; its
                // generic state declaration only needs widening here.
                const view = builder.finish();
                return view as LegacySessionLike;
            });
            if (!unified) return null;
            warnTailGaps(id, unified as unknown as { tailGaps?: number });
            return unified;
        } catch (err) {
            loggerLog("warn", `[storage] unified load failed for ${id} (${String(err)}) — falling back to the legacy file`);
            return null;
        }
    }

    /** Lazy resident fields share the same source header without rebuilding a session. */
    readResidentFieldsFor(id: string, fields: { metadata?: boolean; blockContents?: boolean }): ResidentFields | null {
        const store = this.sync;
        if (store === null) return null;
        try {
            return store.readSnapshot(() => {
                const header = store.getLoadHeader(id);
                if (!header) return null;
                const result: ResidentFields = { header };
                if (fields.metadata) {
                    const json = store.getMetadataJson(id);
                    if (json === null) return null;
                    result.metadata = JSON.parse(json) as Record<string, unknown>;
                }
                if (fields.blockContents) {
                    const contents: NonNullable<ResidentFields["blockContents"]> = new Map();
                    for (let offset = 0; ; offset += VIEW_READ_BATCH_SIZE) {
                        const page = store.getBlockContents(id, { limit: VIEW_READ_BATCH_SIZE, offset });
                        const blocks = Array.isArray(page) ? page : [];
                        appendBlockContents(contents, blocks);
                        if (blocks.length < VIEW_READ_BATCH_SIZE) break;
                    }
                    mergeOrphanBlockContents(contents, JSON.stringify(store.getOrphanViews(id) ?? {}));
                    result.blockContents = contents;
                }
                return result;
            });
        } catch (err) {
            loggerLog("warn", `[storage] resident field load failed for ${id} (${String(err)}) — falling back to the legacy file`);
            return null;
        }
    }

    activeBlockCount(id: string): number | null {
        if (this.sync === null) return null;
        try {
            return this.sync.activeBlockCount(id);
        } catch {
            return null;
        }
    }

    /** Organic import (full mode): ingest a legacy record the index has not
     *  seen so future loads serve from the unified store. The envelope is a
     *  PRUNED render (possibly from another writer): the index's stored block
     *  lineage and lifetime stats stay authoritative (ingestSession's
     *  envelopeImport contract, 2026-11-21 / #7156) — the envelope contributes
     *  its new messages, and its block structure only when the index has none
     *  for the session. Never throws. */
    importRecord(record: unknown): LegacySessionLike | null {
        if (this.sync === null) return null;
        try {
            const legacy = this.legacyLoad(record);
            if (!legacy) return null;
            // #3818: same orphan-contents guard as record() — a record the
            // index cannot represent faithfully must not be served from a
            // viewFor rebuild; callers fall back to the envelope itself.
            // #4216/#4242: orphan shape is representable (journal rides the
            // plan) — import normally instead of rejecting.
            this.sync.ingestSession(planIngest(legacy), undefined, { envelopeImport: true });
            this.stats.imports++;
            loggerLog("info", `[storage] unified import on first open: ${legacy.id}`);
            return legacy;
        } catch (err) {
            loggerLog("warn", `[storage] unified import failed for a legacy record (${String(err)}) — serving the legacy view`);
            return null;
        }
    }

    /** GC parity: remove the session's rows when the legacy files are deleted. */
    remove(id: string): void {
        try {
            this.sync.deleteSession(id);
        } catch (err) {
            loggerLog("warn", `[storage] unified remove failed for ${id} (${String(err)})`);
        }
    }

    // ---- Phase 2 checkpoints/replicas (#2671) -------------------------------
    // Thin pass-throughs so callers never touch the raw UnifiedStore. All
    // throw (never log-and-swallow): replica management is an explicit
    // operator action, unlike the never-throw shadow mirrors above.

    createCheckpoint(cp: Parameters<UnifiedStore["insertCheckpoint"]>[0]): void {
        if (this.sync === null) throw new Error('[storage] sync checkpoint API unavailable on a network backend — use the async twin');
        this.sync.insertCheckpoint(cp);
    }

    listCheckpoints(sessionId?: string): CheckpointRow[] {
        return this.sync.listCheckpoints(sessionId);
    }

    /** Ingest freshness watermark for load-side import gating (null = never
     *  ingested). See SessionStore.buildForLoadAll for the race this guards. */
    sessionUpdatedAt(sessionId: string): number | null {
        if (this.sync === null) return null;
        return this.sync.sessionUpdatedAt(sessionId);
    }

    sessionIdentity(sessionId: string): { protocol?: string; origin?: string } | null {
        if (this.sync === null) return null;
        return this.sync.sessionIdentity(sessionId);
    }


    /** #3301: message rows for specific ids (+ seq±1 neighbors) — stored
     *  decompositions for fold-anchor backfill after a wire-shape flip. */
    messagesForIds(sessionId: string, msgIds: readonly string[], includeNeighbors: boolean): { seq: number; msgId: string; content: string }[] {
        if (!this.sync) return []; // network backends cannot serve the sync decomposition lookup (#3931 architecture)
        return this.sync.messagesForIds(sessionId, msgIds, includeNeighbors);
    }

    /** All sessions row ids present in the index (#2960 R2.1). Used by the
     *  full-mode boot union so rows whose legacy file disappeared remain
     *  enumerable. */
    listSessionIds(): string[] {
        if (this.sync === null) return [];
        return this.sync.listSessionIds();
    }

    /** Identity lookup passthrough (#2960 R2.1). */
    lookupConversation(namespace: string, conversationId: string): string | null {
        if (this.sync === null) return null;
        return this.sync.lookupConversation(namespace, conversationId);
    }

    /** #3049: O(1) counter probe backing the persist stale-guard fast path.
     *  Throws like every other pass-through when the store rejects it; the
     *  guard treats any failure as "no fast path" and falls back to the full
     *  envelope read. */
    sessionCounters(sessionId: string): { requests: number; nextBlockId: number } | null {
        if (this.sync === null) return null;
        return this.sync.sessionCounters(sessionId);
    }

    listConversationBindings(namespace?: string): { namespace: string; conversationId: string; sessionId: string; claimedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listConversationBindings(namespace);
    }

    /** Summary fast-path rows (#2960 R2.1): export/web lists serve from one
     *  SQL instead of walking + parsing every legacy file. */
    /** #3248: raw canonical rows for the incremental lane (core-form
     *  message JSON in seq order — exactly what planIngest interned). */
    /** #3901/#3463: pass-through GC + restore (see UnifiedStore.gc). */
    /** #4175: online consistent snapshot (sqlite only — VACUUM INTO). */
    backupInto(dstPath: string, opts?: { verify?: boolean }): number {
        if (this.sync === null) throw new Error("backup is a sqlite-store operation (VACUUM INTO)");
        return this.sync.backupInto(dstPath, opts);
    }

    gc(opts: { archiveAfterDays: number; archiveDir: string; vacuum?: "full" | "incremental"; excludeSessionIds?: ReadonlySet<string>; onArchived?: (sessionId: string) => void }): { archived: number; contentRowsDeleted: number } {
        if (this.sync === null) return { archived: 0, contentRowsDeleted: 0 };
        return this.sync.gc(opts);
    }

    restoreArchived(sessionId: string, opts: { archiveDir: string }): { ok: boolean; reason?: string } {
        if (this.sync === null) return { ok: false, reason: 'async backend — use restoreArchivedAsync' };
        return this.sync.restoreArchived(sessionId, opts);
    }

    /** #3928: pass-through single-session archive / footprint / shrink
     *  (see UnifiedStore equivalents) for the CLI maintenance surface.
     *  Network backends (#3931 step 3) have no sync store — degrade like
     *  the neighboring sync facades. */
    archiveSession(sessionId: string, opts: { archiveDir: string }): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-session archive unavailable" };
        return this.sync.archiveSession(sessionId, opts);
    }

    /** #5312: full transcript id set + block rows for the foreign-block sweep
     *  (reads degrade like the neighboring sync facades on network backends). */
    allMessageIds(sessionId: string): string[] {
        if (this.sync === null) return [];
        return this.sync.allMessageIds(sessionId);
    }

    getBlocks(sessionId: string): ReturnType<import("./store.ts").UnifiedStore["getBlocks"]> {
        if (this.sync === null) return [];
        return this.sync.getBlocks(sessionId);
    }

    /** #5312: reversible single-block archive / restore (see UnifiedStore). */
    archiveBlock(sessionId: string, blockId: string, opts: { archiveDir: string }): { ok: boolean; exportPath?: string; reason?: string; contentRowsDeleted?: number } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-block archive unavailable" };
        return this.sync.archiveBlock(sessionId, blockId, opts);
    }

    restoreBlock(sessionId: string, blockId: string, opts: { archiveDir: string }): { ok: boolean; reason?: string } {
        if (this.sync === null) return { ok: false, reason: "async backend — single-block restore unavailable" };
        return this.sync.restoreBlock(sessionId, blockId, opts);
    }

    sessionStorageStats(sessionId: string): import("./store.ts").SessionStorageStats | null {
        if (this.sync === null) return null;
        return this.sync.sessionStorageStats(sessionId);
    }

    vacuum(mode: "full" | "incremental"): void {
        if (this.sync === null) throw new Error("[storage] sync vacuum unavailable on a network backend");
        return this.sync.vacuum(mode);
    }

    gcPlan(archiveAfterDays: number, now?: number): import("./store.ts").GcPlan | null {
        if (this.sync === null) return null;
        return this.sync.gcPlan(archiveAfterDays, now);
    }

    listGcCandidates(cutoffMs: number): import("./store.ts").UnifiedGcCandidate[] {
        if (this.sync === null) return [];
        return this.sync.listGcCandidates(cutoffMs);
    }

    getGcCandidateById(sessionId: string): import("./store.ts").UnifiedGcCandidate | null {
        if (this.sync === null) return null;
        return this.sync.getGcCandidateById(sessionId);
    }

    storageDiskSummary(): import("./store.ts").StorageDiskSummary | null {
        if (this.sync === null) return null;
        return this.sync.storageDiskSummary();
    }

    compactStorage(opts?: { batchSize?: number; vacuum?: "full" | "incremental" | "none" }): import("./store.ts").StorageCompactResult | null {
        if (this.sync === null) return null;
        return this.sync.compactStorage(opts);
    }

    async compactStorageAsync(opts?: { batchSize?: number; vacuum?: "full" | "incremental" | "none"; shouldAbort?: () => boolean }): Promise<import("./store.ts").StorageCompactResult | null> {
        if (this.sync === null) return null;
        return await this.sync.compactStorageAsync(opts);
    }

    /** #4612: live foreign writer on the unified db (#4175 lock discipline) —
     *  the gc full-vacuum preflight signal. Null when unavailable or nobody
     *  else is provably writing. */
    activeForeignWriter(): number | null {
        if (this.sync === null) return null;
        return this.sync.activeForeignWriter();
    }

    rawMessages(sessionId: string, fromSeqExclusive?: number): { seq: number; content: string; ts: number | null }[] {
        if (this.sync === null) return [];
        return this.sync.getMessages(sessionId, fromSeqExclusive !== undefined ? { fromSeqExclusive } : undefined).map((m) => ({ seq: m.seq, content: m.content, ts: m.ts ?? null }));
    }

    /** #3756 snapshot render: the logical view's seq pointer list
     *  (tail_json.tailSeqs). Null when absent/malformed. */
    tailSeqs(sessionId: string): number[] | null {
        if (this.sync === null) return null;
        return this.sync.tailSeqs(sessionId);
    }

    /** #3756 snapshot render: full row view (id/ref/hash included) of the
     *  unified transcript in seq order — the render source for the outbound
     *  prefix. Same rows as rawMessages, plus the identity columns the
     *  coverage matcher needs (msgId for fast path, ref for the
     *  upgrade-tolerant interval path, contentHash for the exact-content
     *  dedup path). */
    /** #D5-5: identity-only rows (no content bytes) for the render lane. */
    messageIdRows(sessionId: string): { seq: number; msgId: string }[] {
        if (this.sync === null) return [];
        return this.sync.messageIdRows(sessionId);
    }

    /** #D5-5: content rows outside the covered intervals only. */
    uncoveredRows(sessionId: string, intervals: readonly [number, number][]): (MessageRow & { contentHash: string })[] {
        if (this.sync === null) return [];
        return this.sync.uncoveredRows(sessionId, intervals);
    }

    tailViewRows(sessionId: string): MessageRow[] {
        if (this.sync === null) return [];
        return this.sync.getMessages(sessionId);
    }

    /** #4738: per-ref stored message bodies (sync store only, like
     *  tailViewRows) — the web preview fallback when host-side native
     *  compaction pruned the resident window. */
    messageContentByRefNums(sessionId: string, refNums: readonly number[]): MessageRefContentRow[] {
        if (this.sync === null || refNums.length === 0) return [];
        return this.sync.messageContentByRefNums(sessionId, refNums);
    }

    /** #6029: per-msg_id stored bodies — the restamp-proof twin of
     *  messageContentByRefNums (sync store only, like its sibling). */
    messageContentByMsgIds(sessionId: string, msgIds: readonly string[]): MessageIdContentRow[] {
        if (this.sync === null || msgIds.length === 0) return [];
        return this.sync.messageContentByMsgIds(sessionId, msgIds);
    }

    sessionSummaries(): SessionSummaryRow[] {
        if (this.sync === null) return [];
        return this.sync.sessionSummaries();
    }

    /** #2960 ③: whole-store CCR read from the sessions row's ccr mirror. */
    getCcr(sessionId: string): MessageContentStore | null {
        if (this.sync === null) return null;
        return this.sync.getCcr(sessionId);
    }

    /** #4316 PR3/3: raw id → canonical seq (single-row ids only) for the
     *  one-time ledger re-stamp. Shadow mode's index may lag files it has
     *  not re-recorded, so like getCcr this is full-trust only: sync store
     *  or nothing — a stale map would re-bind citations wrongly. */
    seqByRaw(sessionId: string): Map<string, number> | null {
        if (this.sync === null) return null;
        return this.sync.seqByRaw(sessionId);
    }

    /** #4316 PR3/3: live (non-retired) message row count. */
    liveRowCount(sessionId: string): number {
        if (this.sync !== null) return this.sync.liveRowCount(sessionId);
        return -1;
    }

    /** #4730: highest live seq — the fork endpoint's inclusive throughSeq
     *  (NOT count - 1: tombstones keep their seq). Null when the unified
     *  store is unavailable or the session has no live rows. */
    lastLiveSeq(sessionId: string): number | null {
        if (this.sync === null) return null;
        return this.sync.lastLiveSeq(sessionId);
    }

    /** #4316 PR3/3: fork adoption row clone (SYNC facade — sqlite only).
     *  Works in shadow AND full mode: cloning parent rows the shadow has
     *  already mirrored keeps the child view self-consistent in both modes;
     *  a parent with no rows (never mirrored) clones nothing and reports
     *  false so the fork proceeds kernel-only. Network backends
     *  (sync === null) cannot serve this sync facade — the fork lane awaits
     *  cloneSessionRowsAsync instead (#4911). */
    cloneSessionRows(parentId: string, childId: string, throughSeq: number): boolean {
        if (this.sync !== null) return this.sync.cloneSessionRows(parentId, childId, throughSeq);
        return false;
    }

    /** #2960 R2.2: web list rows (stats/metadata JSON + block aggregates). */
    webSummaryRows(): WebSummaryRow[] {
        if (this.sync === null) return [];
        return this.sync.webSummaryRows();
    }

    clearConflictEvents(sessionId?: string): { events: number; sessions: number; found: boolean; clearedById: Record<string, number> } {
        if (this.sync === null) return { events: 0, sessions: 0, found: false, clearedById: {} };
        return this.sync.clearConflictEventsInDb(sessionId);
    }

    // ------------------------------------------------------------------
    // Extension namespaces (#3069 v4): thin passthroughs. Works in shadow
    // AND full mode — extension state is side-table substrate (like
    // checkpoints), not part of the legacy load path.
    // ------------------------------------------------------------------

    setSessionExt(sessionId: string, key: string, value: unknown): void {
        if (this.sync === null) return;
        this.sync.setSessionExt(sessionId, key, value);
    }

    getSessionExt(sessionId: string, key: string): unknown {
        if (this.sync === null) return null;
        return this.sync.getSessionExt(sessionId, key);
    }

    listSessionExt(sessionId: string): { key: string; value: unknown; updatedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listSessionExt(sessionId);
    }

    deleteSessionExt(sessionId: string, key?: string): number {
        if (this.sync === null) return 0;
        return this.sync.deleteSessionExt(sessionId, key);
    }

    setKv(namespace: string, key: string, value: unknown): void {
        if (this.sync === null) return;
        this.sync.setKv(namespace, key, value);
    }

    getKv(namespace: string, key: string): unknown {
        if (this.sync === null) return null;
        return this.sync.getKv(namespace, key);
    }

    listKv(namespace?: string, keyPrefix?: string): { namespace: string; key: string; value: unknown; updatedAt: number }[] {
        if (this.sync === null) return [];
        return this.sync.listKv(namespace, keyPrefix);
    }

    deleteKv(namespace: string, key?: string): number {
        if (this.sync === null) return 0;
        return this.sync.deleteKv(namespace, key);
    }

    /** Fork publication is strict: clone and initial state land together, or nothing lands. */
    createFork(parentId: string, child: LegacySessionLike): boolean {
        const initial = planIngest(child);
        const throughSeq = this.sync.lastLiveSeq(parentId);
        return this.sync.cloneSessionRows(parentId, child.id, throughSeq ?? -1, initial);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        try {
            this.sync.close();
        } catch (err) {
            loggerLog("warn", `[storage] sidecar sqlite close failed — handle may stay locked: ${String(err)}`);
        }
    }
}

/** #4390: tail/pluginSnapshot pointers whose backing row is gone used to be
 *  silently dropped — the view shrank with no trace (legacy tail 缺行静默
 *  缩水). Make it loud: every load path reports the gap count. */
function warnTailGaps(id: string, view: { tailGaps?: number }): void {
    if ((view.tailGaps ?? 0) > 0) {
        loggerLog("warn", `[storage] ${view.tailGaps} tail pointer(s) for ${id} reference missing rows — view is shorter than the recorded tail (#4390)`);
    }
}

