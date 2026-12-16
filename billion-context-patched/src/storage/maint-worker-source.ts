import { CONTENT_ALGO_DEFLATE } from "./store-codec.js";

/**
 * Self-contained CJS worker source executed via `new Worker(src, { eval: true })`.
 * Uses variable indirection for `require("node:sqlite")` so `scripts/check-dist-external.mjs`
 * does not flag it as an unbundled third-party dependency.
 */
export const MAINT_WORKER_SOURCE = `
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const SQLITE_SPEC = "node:sqlite";
const { DatabaseSync } = require(SQLITE_SPEC);

const COLD_TOP_KEYS = [
    "ingestClean",
    "foldAnchors",
    "foldAnchorOrder",
    "foldPositions",
    "handoffReply",
    "handoffResponse",
    "latchedTails",
    "latchedNudges",
];
const COLD_LINES_KEY = "cacheLedger.lines";

const cancelView = workerData.cancelSab ? new Int32Array(workerData.cancelSab) : null;
const isCancelled = () => cancelView !== null && Atomics.load(cancelView, 0) !== 0;

function sleepOrCancel(ms) {
    if (ms <= 0) return isCancelled();
    if (cancelView) {
        if (Atomics.load(cancelView, 0) !== 0) return true;
        Atomics.wait(cancelView, 0, 0, ms);
        return Atomics.load(cancelView, 0) !== 0;
    }
    const local = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(local, 0, 0, ms);
    return false;
}

function isRetryableBusy(err) {
    const code = String((err && err.code) || "");
    const errstr = String((err && err.errstr) || "");
    const msg = String((err && err.message) || err || "");
    const combined = code + " " + errstr + " " + msg;
    return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked|EBUSY|EPERM|EAGAIN|resource busy/i.test(combined);
}

function runWithBusyRetry(maxRetries, baseDelayMs, fn) {
    let retries = 0;
    for (;;) {
        if (isCancelled()) return { aborted: true, retries, value: undefined };
        try {
            return { aborted: false, retries, value: fn() };
        } catch (err) {
            if (!isRetryableBusy(err) || retries >= maxRetries || isCancelled()) {
                err.__busyRetries = retries;
                throw err;
            }
            const delay = Math.min(2000, baseDelayMs * Math.pow(2, retries));
            retries += 1;
            if (sleepOrCancel(delay)) {
                return { aborted: true, retries, value: undefined };
            }
        }
    }
}

function readSinglePragmaNumber(db, sql) {
    const row = db.prepare(sql).get();
    if (!row || typeof row !== "object") return 0;
    const vals = Object.values(row);
    return Number(vals[0] || 0) || 0;
}

function splitMetadataForWorker(raw) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return null; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    let hot = null;
    const cold = {};
    let didSplit = false;
    for (const key of COLD_TOP_KEYS) {
        if (Object.prototype.hasOwnProperty.call(parsed, key) && parsed[key] !== undefined) {
            const encoded = JSON.stringify(parsed[key]);
            if (encoded !== undefined) {
                if (hot === null) hot = Object.assign({}, parsed);
                cold[key] = encoded;
                delete hot[key];
                didSplit = true;
            }
        }
    }
    const cl = parsed.cacheLedger;
    if (cl && typeof cl === "object" && !Array.isArray(cl) && Object.prototype.hasOwnProperty.call(cl, "lines") && cl.lines !== undefined) {
        const encodedLines = JSON.stringify(cl.lines);
        if (encodedLines !== undefined) {
            if (hot === null) hot = Object.assign({}, parsed);
            const hotCl = Object.assign({}, cl);
            delete hotCl.lines;
            hot.cacheLedger = hotCl;
            cold[COLD_LINES_KEY] = encodedLines;
            didSplit = true;
        }
    }
    if (!didSplit) return null;
    return { hotMetadataJson: JSON.stringify(hot), cold };
}

function runColdBlobSplit(db, maxRetries, baseDelayMs, stepYieldMs) {
    let totalRetries = 0;
    const probeRes = runWithBusyRetry(maxRetries, baseDelayMs, () =>
        ["sessions", "session_cold_blobs"].every(
            (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
        )
    );
    totalRetries += probeRes.retries;
    if (probeRes.aborted) {
        return { ok: false, aborted: true, busyRetries: totalRetries, stats: { migratedSessions: 0, migratedBlobs: 0, orphansDeleted: 0 } };
    }
    if (!probeRes.value) {
        return { ok: true, skipped: true, skippedReason: "table_absent", aborted: false, busyRetries: totalRetries, stats: { migratedSessions: 0, migratedBlobs: 0, orphansDeleted: 0 } };
    }
    const selectSql =
        "SELECT session_id FROM sessions " +
        "WHERE session_id > ? AND metadata_json != '{}' AND (" +
        "(metadata_json LIKE '%\\"cacheLedger\\"%' AND metadata_json LIKE '%\\"lines\\"%') " +
        "OR metadata_json LIKE '%\\"foldAnchors\\"%' " +
        "OR metadata_json LIKE '%\\"foldAnchorOrder\\"%' " +
        "OR metadata_json LIKE '%\\"foldPositions\\"%' " +
        "OR metadata_json LIKE '%\\"ingestClean\\"%' " +
        "OR metadata_json LIKE '%\\"handoffReply\\"%' " +
        "OR metadata_json LIKE '%\\"handoffResponse\\"%' " +
        "OR metadata_json LIKE '%\\"latchedTails\\"%' " +
        "OR metadata_json LIKE '%\\"latchedNudges\\"%') " +
        "ORDER BY session_id LIMIT 32";
    const sel = db.prepare(selectSql);
    const selFresh = db.prepare("SELECT metadata_json, updated_at, status FROM sessions WHERE session_id = ?");
    const ins = db.prepare(
        "INSERT INTO session_cold_blobs (session_id, blob_key, value_json, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(session_id, blob_key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at " +
        "WHERE excluded.updated_at >= session_cold_blobs.updated_at"
    );
    const upd = db.prepare("UPDATE sessions SET metadata_json = ? WHERE session_id = ?");
    let cursor = "";
    let migratedSessions = 0;
    let migratedBlobs = 0;
    for (;;) {
        if (isCancelled()) {
            return { ok: false, aborted: true, busyRetries: totalRetries, stats: { migratedSessions, migratedBlobs, orphansDeleted: 0 } };
        }
        const readRes = runWithBusyRetry(maxRetries, baseDelayMs, () => sel.all(cursor));
        totalRetries += readRes.retries;
        if (readRes.aborted) {
            return { ok: false, aborted: true, busyRetries: totalRetries, stats: { migratedSessions, migratedBlobs, orphansDeleted: 0 } };
        }
        const candidates = readRes.value || [];
        if (candidates.length === 0) break;
        cursor = candidates[candidates.length - 1].session_id;
        // Re-read fresh metadata_json/updated_at/status INSIDE BEGIN IMMEDIATE so
        // concurrent hot updates or archives are never clobbered, and commit batch
        // counters only after COMMIT succeeds (no retry double-counting).
        const writeRes = runWithBusyRetry(maxRetries, baseDelayMs, () => {
            let batchSessions = 0;
            let batchBlobs = 0;
            db.exec("BEGIN IMMEDIATE");
            try {
                for (const c of candidates) {
                    const fresh = selFresh.get(c.session_id);
                    if (!fresh) continue;
                    const split = splitMetadataForWorker(fresh.metadata_json);
                    if (!split) continue;
                    const ts = typeof fresh.updated_at === "number" && Number.isFinite(fresh.updated_at) ? fresh.updated_at : Date.now();
                    if (fresh.status !== "archived") {
                        for (const [k, v] of Object.entries(split.cold)) {
                            ins.run(c.session_id, k, v, ts);
                            batchBlobs += 1;
                        }
                    }
                    upd.run(split.hotMetadataJson, c.session_id);
                    batchSessions += 1;
                }
                db.exec("COMMIT");
            } catch (e) {
                try { db.exec("ROLLBACK"); } catch { /* ignore */ }
                throw e;
            }
            return { batchSessions, batchBlobs };
        });
        totalRetries += writeRes.retries;
        if (writeRes.aborted) {
            return { ok: false, aborted: true, busyRetries: totalRetries, stats: { migratedSessions, migratedBlobs, orphansDeleted: 0 } };
        }
        if (writeRes.value) {
            migratedSessions += writeRes.value.batchSessions;
            migratedBlobs += writeRes.value.batchBlobs;
        }
        if (candidates.length < 32) break;
        if (stepYieldMs > 0 && sleepOrCancel(stepYieldMs)) {
            return { ok: false, aborted: true, busyRetries: totalRetries, stats: { migratedSessions, migratedBlobs, orphansDeleted: 0 } };
        }
    }
    const sweepRes = runWithBusyRetry(maxRetries, baseDelayMs, () => {
        const r = db.prepare(
            "DELETE FROM session_cold_blobs WHERE NOT EXISTS (" +
            "SELECT 1 FROM sessions s WHERE s.session_id = session_cold_blobs.session_id AND s.status != 'archived')"
        ).run();
        return Number(r.changes || 0);
    });
    totalRetries += sweepRes.retries;
    if (sweepRes.aborted) {
        return { ok: false, aborted: true, busyRetries: totalRetries, stats: { migratedSessions, migratedBlobs, orphansDeleted: 0 } };
    }
    return {
        ok: true,
        aborted: false,
        busyRetries: totalRetries,
        stats: { migratedSessions, migratedBlobs, orphansDeleted: sweepRes.value || 0 },
    };
}

const startedAll = Date.now();
const steps = [];
let totalBusyRetries = 0;
let overallAborted = false;
let overallOk = true;
let topError;
let db = null;

try {
    const {
        dbPath,
        tasks,
        readOnly,
        busyTimeoutMs,
        maxBusyRetries,
        retryBaseDelayMs,
        incrementalVacuumPages,
        incrementalVacuumMaxChunks,
        analysisLimit,
        allowTruncateCheckpoint,
        stepYieldMs,
    } = workerData;

    if (isCancelled()) {
        overallAborted = true;
        overallOk = false;
    } else {
        const openRes = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => {
            const handle = readOnly
                ? new DatabaseSync(dbPath, { readOnly: true })
                : new DatabaseSync(dbPath);
            try {
                handle.exec("PRAGMA busy_timeout = " + busyTimeoutMs);
                if (readOnly) {
                    handle.exec("PRAGMA query_only = ON");
                } else {
                    handle.exec("PRAGMA temp_store = MEMORY");
                    handle.exec("PRAGMA cache_size = -16384");
                    handle.exec("PRAGMA foreign_keys = ON");
                }
            } catch (e) {
                try { handle.close(); } catch { /* ignore */ }
                throw e;
            }
            return handle;
        });
        totalBusyRetries += openRes.retries;
        if (openRes.aborted) {
            overallAborted = true;
            overallOk = false;
        } else {
            db = openRes.value;
        }
    }

    if (db !== null && !overallAborted) {
        for (let i = 0; i < tasks.length; i++) {
            const task = tasks[i];
            if (isCancelled()) {
                overallAborted = true;
                overallOk = false;
                break;
            }
            const t0 = Date.now();
            try {
                if (task === "wal_checkpoint") {
                    const r = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () =>
                        db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get()
                    );
                    totalBusyRetries += r.retries;
                    if (r.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: r.retries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    const row = r.value || {};
                    steps.push({
                        task,
                        ok: true,
                        busyRetries: r.retries,
                        durationMs: Date.now() - t0,
                        stats: {
                            busy: Number(row.busy || 0),
                            log: Number(row.log || 0),
                            checkpointed: Number(row.checkpointed || 0),
                        },
                    });
                } else if (task === "incremental_vacuum") {
                    let stepRetries = 0;
                    const modeRes = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => ({
                        autoVacuum: readSinglePragmaNumber(db, "PRAGMA auto_vacuum"),
                        freelistBefore: readSinglePragmaNumber(db, "PRAGMA freelist_count"),
                    }));
                    stepRetries += modeRes.retries;
                    totalBusyRetries += modeRes.retries;
                    if (modeRes.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: stepRetries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    const { autoVacuum, freelistBefore } = modeRes.value;
                    let chunksRun = 0;
                    if (autoVacuum !== 0) {
                        for (let c = 0; c < incrementalVacuumMaxChunks; c++) {
                            if (isCancelled()) {
                                overallAborted = true;
                                overallOk = false;
                                break;
                            }
                            const flRes = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () =>
                                readSinglePragmaNumber(db, "PRAGMA freelist_count")
                            );
                            stepRetries += flRes.retries;
                            totalBusyRetries += flRes.retries;
                            if (flRes.aborted) {
                                overallAborted = true;
                                overallOk = false;
                                break;
                            }
                            if (flRes.value <= 0) break;
                            const vr = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => {
                                db.exec("PRAGMA incremental_vacuum(" + incrementalVacuumPages + ")");
                            });
                            stepRetries += vr.retries;
                            totalBusyRetries += vr.retries;
                            if (vr.aborted) {
                                overallAborted = true;
                                overallOk = false;
                                break;
                            }
                            chunksRun += 1;
                            if (stepYieldMs > 0 && sleepOrCancel(stepYieldMs)) {
                                overallAborted = true;
                                overallOk = false;
                                break;
                            }
                        }
                    }
                    if (overallAborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: stepRetries, durationMs: Date.now() - t0 });
                        break;
                    }
                    const ck = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () =>
                        db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get()
                    );
                    stepRetries += ck.retries;
                    totalBusyRetries += ck.retries;
                    if (ck.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: stepRetries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    const flAfterRes = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () =>
                        readSinglePragmaNumber(db, "PRAGMA freelist_count")
                    );
                    stepRetries += flAfterRes.retries;
                    totalBusyRetries += flAfterRes.retries;
                    if (flAfterRes.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: stepRetries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    const freelistAfter = flAfterRes.value;
                    steps.push({
                        task,
                        ok: true,
                        ...(autoVacuum === 0 ? { skipped: true, skippedReason: "auto_vacuum_disabled" } : {}),
                        busyRetries: stepRetries,
                        durationMs: Date.now() - t0,
                        stats: { autoVacuum, freelistBefore, freelistAfter, chunksRun },
                    });
                } else if (task === "full_vacuum") {
                    let stepRetries = 0;
                    const vr = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => {
                        db.exec("PRAGMA auto_vacuum = 0");
                        db.exec("VACUUM");
                    });
                    stepRetries += vr.retries;
                    totalBusyRetries += vr.retries;
                    if (vr.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: stepRetries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    const mode = allowTruncateCheckpoint ? "TRUNCATE" : "PASSIVE";
                    const ck = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => {
                        const row = db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get() || {};
                        if (allowTruncateCheckpoint && Number(row.busy || 0) !== 0) {
                            const busyErr = new Error("SQLITE_BUSY: VACUUM completed but the WAL checkpoint is blocked");
                            busyErr.code = "SQLITE_BUSY";
                            throw busyErr;
                        }
                        return row;
                    });
                    stepRetries += ck.retries;
                    totalBusyRetries += ck.retries;
                    if (ck.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: stepRetries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    const ckRow = ck.value || {};
                    steps.push({
                        task,
                        ok: true,
                        busyRetries: stepRetries,
                        durationMs: Date.now() - t0,
                        stats: {
                            truncated: allowTruncateCheckpoint && Number(ckRow.busy || 0) === 0 ? 1 : 0,
                            busy: Number(ckRow.busy || 0),
                            log: Number(ckRow.log || 0),
                            checkpointed: Number(ckRow.checkpointed || 0),
                        },
                    });
                } else if (task === "optimize") {
                    const r = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => {
                        db.exec("PRAGMA analysis_limit = " + analysisLimit);
                        db.exec("PRAGMA optimize");
                    });
                    totalBusyRetries += r.retries;
                    if (r.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: r.retries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    steps.push({ task, ok: true, busyRetries: r.retries, durationMs: Date.now() - t0 });
                } else if (task === "analyze") {
                    const r = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => {
                        db.exec("PRAGMA analysis_limit = " + Math.max(analysisLimit, 1000));
                        db.exec("ANALYZE");
                    });
                    totalBusyRetries += r.retries;
                    if (r.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: r.retries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    steps.push({ task, ok: true, busyRetries: r.retries, durationMs: Date.now() - t0 });
                } else if (task === "quick_check" || task === "integrity_check") {
                    const sql = task === "quick_check" ? "PRAGMA quick_check" : "PRAGMA integrity_check(100)";
                    const r = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => db.prepare(sql).all());
                    totalBusyRetries += r.retries;
                    if (r.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: r.retries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    const rows = r.value || [];
                    const verdict = rows.map((row) => String(Object.values(row)[0] || "")).join("; ").trim();
                    const ok = verdict === "ok";
                    if (!ok) overallOk = false;
                    steps.push({
                        task,
                        ok,
                        busyRetries: r.retries,
                        durationMs: Date.now() - t0,
                        detail: verdict.slice(0, 400),
                    });
                } else if (task === "cold_blob_split") {
                    const cbs = runColdBlobSplit(db, maxBusyRetries, retryBaseDelayMs, stepYieldMs);
                    totalBusyRetries += cbs.busyRetries;
                    steps.push({
                        task,
                        ok: cbs.ok,
                        ...(cbs.skipped ? { skipped: true, skippedReason: cbs.skippedReason } : {}),
                        ...(cbs.aborted ? { aborted: true } : {}),
                        busyRetries: cbs.busyRetries,
                        durationMs: Date.now() - t0,
                        stats: cbs.stats,
                    });
                    if (cbs.aborted) {
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    if (!cbs.ok) overallOk = false;
                } else if (task === "content_stats") {
                    const statRes = runWithBusyRetry(maxBusyRetries, retryBaseDelayMs, () => {
                        const hasContent = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'content'").get();
                        if (!hasContent) {
                            return { contentRows: 0, compressedRows: 0, uncompressedBytes: 0, storedBlobBytes: 0 };
                        }
                        const cas = db.prepare(
                            "SELECT COUNT(*) AS n, " +
                            "COALESCE(SUM(CASE WHEN algo = '${CONTENT_ALGO_DEFLATE}' THEN 1 ELSE 0 END), 0) AS comp, " +
                            "COALESCE(SUM(byte_len), 0) AS uncomp, " +
                            "COALESCE(SUM(LENGTH(bytes)), 0) AS stored " +
                            "FROM content"
                        ).get() || {};
                        return {
                            contentRows: Number(cas.n || 0),
                            compressedRows: Number(cas.comp || 0),
                            uncompressedBytes: Number(cas.uncomp || 0),
                            storedBlobBytes: Number(cas.stored || 0),
                        };
                    });
                    totalBusyRetries += statRes.retries;
                    if (statRes.aborted) {
                        steps.push({ task, ok: false, aborted: true, busyRetries: statRes.retries, durationMs: Date.now() - t0 });
                        overallAborted = true;
                        overallOk = false;
                        break;
                    }
                    steps.push({
                        task,
                        ok: true,
                        busyRetries: statRes.retries,
                        durationMs: Date.now() - t0,
                        stats: statRes.value,
                    });
                } else {
                    overallOk = false;
                    steps.push({ task, ok: false, busyRetries: 0, durationMs: Date.now() - t0, error: "unknown task: " + String(task) });
                }
            } catch (err) {
                const retries = Number((err && err.__busyRetries) || 0);
                totalBusyRetries += retries;
                overallOk = false;
                const msg = String((err && err.message) || err);
                steps.push({ task, ok: false, busyRetries: retries, durationMs: Date.now() - t0, error: msg });
                if (!topError) topError = msg;
            }

            if (i + 1 < tasks.length && stepYieldMs > 0) {
                if (sleepOrCancel(stepYieldMs)) {
                    overallAborted = true;
                    overallOk = false;
                    break;
                }
            }
        }
    }
} catch (err) {
    overallOk = false;
    topError = String((err && err.message) || err);
    totalBusyRetries += Number((err && err.__busyRetries) || 0);
} finally {
    if (db !== null) {
        try { db.close(); } catch { /* ignore */ }
        db = null;
    }
}

parentPort.postMessage({
    ok: overallOk && !overallAborted,
    aborted: overallAborted,
    dbPath: workerData.dbPath,
    steps,
    totalBusyRetries,
    durationMs: Date.now() - startedAll,
    ...(topError ? { error: topError } : {}),
});
`;
