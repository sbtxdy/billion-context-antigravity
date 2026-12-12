import path from "node:path";
import { effectiveJsonWriterOff, resolveStorageMode, resolveStorageWalJournalSizeLimit, unifiedSelectionIsSqlite, type StorageMode } from "../knobs.js";
import { log as loggerLog } from "../logger.js";
import type { LegacySessionLike } from "./ingest.js";
import { recordSidecarInstance, recordSidecarOpenFailure } from "./runtime-status.js";
import type { UnifiedShadow } from "./shadow.js";
import { legacyDegradeAllowed, markIntegrityQuickCheckFailed, sqliteOpenFailureHint, storageStancePureSqlite } from "./shadow-policy.js";
import { sqliteCorruptionDetail } from "./sqlite-errors.js";
import { UnifiedStore } from "./store.js";
import { StorageIntegrityError } from "./store-types.js";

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
    markIntegrityQuickCheckFailed(); // proven-corrupt: operator hand-fix only — no in-process auto-retry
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

export function openUnifiedShadow(
    dir: string,
    env: NodeJS.ProcessEnv,
    legacyLoad: ((record: unknown) => LegacySessionLike | null) | undefined,
    fileUnified: string | undefined,
    fileWalLimit: number | undefined,
    fileJsonWriter: string | undefined,
    backgroundIntegrity: boolean,
    createShadow: (
        mode: StorageMode,
        store: UnifiedStore,
        legacyLoad: (record: unknown) => LegacySessionLike | null,
        dbPath: string,
    ) => UnifiedShadow,
): UnifiedShadow | null {
    const mode = resolveStorageMode(env, fileUnified);
    if (mode === "legacy") return null;
    const walLimit = resolveStorageWalJournalSizeLimit(env, fileWalLimit);
    let store: UnifiedStore;
    try {
        try {
            store = UnifiedStore.open(`${dir}/index.db`, undefined, {
                walJournalSizeLimitBytes: walLimit,
                backgroundIntegrity,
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
            markIntegrityQuickCheckFailed(); // proven-corrupt: operator hand-fix only — no in-process auto-retry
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
    const shadow = createShadow(mode, store, legacyLoad ?? (() => null), path.join(dir, "index.db"));
    recordSidecarInstance(shadow);
    const engineTag = ` [engine: ${store.engine}/${store.engineSource}]`;
    const walTag =
        walLimit > 0 && store.lockHolder() !== null
            ? ` [wal-cap: 0 (bypassed ${walLimit}: foreign-writer)]`
            : ` [wal-cap: ${walLimit}]`;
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
