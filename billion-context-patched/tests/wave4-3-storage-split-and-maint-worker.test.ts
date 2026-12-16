import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { handleAdminRoute } from "../src/server/admin.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { loadLegacyView, planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { migrateSchema } from "../src/storage/schema.ts";
import {
    COLD_CACHE_LEDGER_LINES_KEY,
    COLD_METADATA_TOP_KEYS,
    migrateLegacyColdBlobs,
    splitMetadataJson,
} from "../src/storage/cold-blobs.ts";
import {
    abortAndDrainBackupWorkers,
    hasBackupWorkerInflight,
    runVacuumBackupInWorker,
} from "../src/storage/backup-worker.ts";
import {
    drainSqliteMaintenanceWorkers,
    hasMaintenanceWorkerInflight,
    runSqliteMaintenanceInWorker,
} from "../src/storage/maint-worker.ts";
import {
    UnifiedStore,
    sha256Hex,
    verifySqliteBackupQuickCheck,
    type IngestSessionInput,
} from "../src/storage/store.ts";

process.env.BILI_PERSIST_ZSTD = "0";
process.env.BILI_STORAGE_UNIFIED = "sqlite";

function rmBestEffort(dir: string): void {
    try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* Windows best-effort cleanup */
    }
}

function buildBulkyMetadata(lineCount = 2048): Record<string, unknown> {
    const lines = Array.from({ length: lineCount }, (_, i) => ({
        ts: 1730000000000 + i * 1000,
        turn: i,
        model: "gemini-4-pro",
        inTok: 40000 + i,
        cachedTok: 32000 + i,
        outTok: 512,
        note: `ledger-entry-${i}-padding-abcdef0123456789`,
    }));
    const foldAnchors: Record<string, unknown> = {};
    const foldAnchorOrder: string[] = [];
    const foldPositions: string[] = [];
    for (let i = 0; i < 600; i++) {
        const id = `msg_${String(i).padStart(5, "0")}`;
        foldAnchors[id] = { blockId: `b${(i % 20) + 1}`, seq: i, hash: `h_${i}_abcdef0123456789` };
        foldAnchorOrder.push(id);
        foldPositions.push(`fp_${i}_${"a".repeat(24)}`);
    }
    return {
        // Hot fields (must stay inline in sessions.metadata_json)
        status: "active",
        title: "Wave 4.3 Hot Session",
        derivedFromSessionId: "parent-sess-001",
        pluginAgent: "antigravity",
        rawInputTokens: 185420,
        lastModel: "gemini-4-pro",
        smallFlag: true,
        conflictEvents: [{ at: 1730000005000, kind: "none" }],
        // Compact cacheLedger summary stays inline; bulky .lines moves to cold table
        cacheLedger: {
            v: 1,
            agg: { turns: lineCount, hitRate: 0.87, cachedTokens: 64_000_000 },
            folds: [{ blockId: "b1", saved: 12000 }],
            lines,
        },
        // Cold top-level blobs
        foldAnchors,
        foldAnchorOrder,
        foldPositions,
        ingestClean: {
            v: 1,
            ids: Array.from({ length: 400 }, (_, i) => `clean_${i}_${"z".repeat(20)}`),
        },
        handoffReply: { request: { turn: 12 }, rows: [{ id: "r1", body: "x".repeat(4096) }] },
        handoffResponse: { request: { turn: 12 }, messages: [{ id: "m1", text: "y".repeat(4096) }] },
        latchedTails: [{ anchorId: "m10", text: "tail-".repeat(500) }],
        latchedNudges: [{ text: "nudge-".repeat(500), count: 2 }],
    };
}

function makeLegacySession(id: string, metadata: Record<string, unknown>, lastSeen = 1730000002000): LegacySessionLike {
    return {
        id,
        createdAt: 1730000000000,
        lastSeen,
        meta: { protocol: "google", title: "Wave 4.3 Hot Session" },
        stats: { requests: 12, inputTokens: 185420 },
        metadata,
        state: {
            blocks: [],
            nextBlockId: 1,
            nextRunId: 1,
            messageRefs: { byRaw: { m1: "m00001" }, byRef: { m00001: "m1" } },
        },
        blockContents: new Map(),
        lastMessages: [{ id: "m1", role: "user", contentType: "text", text: "hello wave 4.3" }],
        lastMessagesFolded: false,
    } as unknown as LegacySessionLike;
}

test("Wave 4.3: hot/cold split keeps sessions.metadata_json < 4KB while transparently hydrating all cold blobs", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w43-split-"));
    const dbPath = path.join(dir, "index.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const store = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
    const raw = openSqliteDatabase(dbPath, "node:sqlite", { readOnly: true }).db;
    try {
        const bulkyMeta = buildBulkyMetadata(2048);
        const fullMetaBytes = Buffer.byteLength(JSON.stringify(bulkyMeta), "utf8");
        assert.ok(fullMetaBytes > 250_000, `expected bulky metadata > 250KB, got ${fullMetaBytes}`);

        const sess = makeLegacySession("sess-split-1", bulkyMeta);
        assert.equal(store.ingestSession(planIngest(sess)), true);

        // 1. Raw sessions.metadata_json MUST be compact (< 4KB single SQLite page) and free of cold keys
        const rawRow = raw
            .prepare("SELECT metadata_json FROM sessions WHERE session_id = ?")
            .get("sess-split-1") as { metadata_json: string };
        const hotBytes = Buffer.byteLength(rawRow.metadata_json, "utf8");
        assert.ok(hotBytes < 4096, `expected hot sessions.metadata_json < 4096B (1 SQLite page), got ${hotBytes}B`);

        const hotParsed = JSON.parse(rawRow.metadata_json) as Record<string, unknown>;
        assert.equal(hotParsed.title, "Wave 4.3 Hot Session");
        assert.equal(hotParsed.derivedFromSessionId, "parent-sess-001");
        assert.equal(hotParsed.rawInputTokens, 185420);
        assert.equal(hotParsed.smallFlag, true);
        assert.deepEqual((hotParsed.cacheLedger as Record<string, unknown>).agg, (bulkyMeta.cacheLedger as Record<string, unknown>).agg);
        assert.equal("lines" in (hotParsed.cacheLedger as Record<string, unknown>), false, "cacheLedger.lines must not remain inline");
        for (const key of COLD_METADATA_TOP_KEYS) {
            assert.equal(key in hotParsed, false, `cold key ${key} must not remain inline in sessions.metadata_json`);
        }

        // 2. Cold blobs table stores all 9 cold keys
        const coldRows = raw
            .prepare("SELECT blob_key, value_json, updated_at FROM session_cold_blobs WHERE session_id = ? ORDER BY blob_key")
            .all("sess-split-1") as Array<{ blob_key: string; value_json: string; updated_at: number }>;
        assert.equal(coldRows.length, COLD_METADATA_TOP_KEYS.length + 1);
        assert.ok(coldRows.some((r) => r.blob_key === COLD_CACHE_LEDGER_LINES_KEY));

        // 3. Full read paths transparently re-hydrate exact deep-equal metadata
        const hydratedRow = store.getSessionRow("sess-split-1")!;
        assert.deepEqual(JSON.parse(hydratedRow.metadataJson), bulkyMeta);
        assert.deepEqual(JSON.parse(store.getMetadataJson("sess-split-1")!), bulkyMeta);
        const view = loadLegacyView({
            session: hydratedRow,
            messages: store.getMessages("sess-split-1"),
            blocks: store.getBlocks("sess-split-1"),
            deadRefs: store.getDeadRefs("sess-split-1"),
            refs: store.getRefs("sess-split-1"),
        });
        assert.deepEqual(view.metadata, bulkyMeta);

        // 4. Web summary and GC candidates keep working cleanly on hot metadata
        const summaries = store.webSummaryRows();
        assert.equal(summaries.length, 1);
        assert.ok(summaries[0]!.metadataJson.length < 2048);
        const summaryMeta = JSON.parse(summaries[0]!.metadataJson) as Record<string, unknown>;
        assert.deepEqual((summaryMeta.cacheLedger as Record<string, unknown>).agg, (bulkyMeta.cacheLedger as Record<string, unknown>).agg);
        const gcCand = store.getGcCandidateById("sess-split-1");
        assert.ok(gcCand);
        assert.equal((JSON.parse(gcCand!.metadataJson) as Record<string, unknown>).rawInputTokens, 185420);

        // 5. Frequent hot-field / updated_at writes skip rewriting unchanged cold blob rows
        const stampsBefore = new Map(coldRows.map((r) => [r.blob_key, r.updated_at]));
        for (let i = 1; i <= 10; i++) {
            const nextMeta = { ...bulkyMeta, rawInputTokens: 185420 + i * 100 };
            store.ingestSession(planIngest(makeLegacySession("sess-split-1", nextMeta, 1730000002000 + i * 5000)));
        }
        const coldRowsAfter = raw
            .prepare("SELECT blob_key, updated_at FROM session_cold_blobs WHERE session_id = ?")
            .all("sess-split-1") as Array<{ blob_key: string; updated_at: number }>;
        for (const r of coldRowsAfter) {
            assert.equal(r.updated_at, stampsBefore.get(r.blob_key), `unchanged cold blob ${r.blob_key} must not be rewritten on hot updates`);
        }

        // 6. Dropping a cold key deletes its extension row cleanly
        const prunedMeta = { ...bulkyMeta };
        delete prunedMeta.foldAnchors;
        store.ingestSession(planIngest(makeLegacySession("sess-split-1", prunedMeta, 1730000099000)));
        const coldMap = store.getColdBlobs("sess-split-1")!;
        assert.equal("foldAnchors" in coldMap, false, "dropped cold key must be removed from session_cold_blobs");
        assert.equal("foldAnchors" in (JSON.parse(store.getMetadataJson("sess-split-1")!) as Record<string, unknown>), false);

        // 7. Direct IngestSessionInput caller (without planIngest) also splits cold blobs cleanly
        const directInput: IngestSessionInput = {
            session: {
                sessionId: "sess-direct-split",
                createdAt: 1000,
                updatedAt: 2000,
                nextBlockId: 1,
                nextRunId: 1,
                metaJson: "{}",
                statsJson: "{}",
                metadataJson: JSON.stringify({ title: "direct", foldAnchors: { x: "a".repeat(8192) } }),
                kstateJson: "{}",
                tailJson: "{}",
                ccrJson: null,
                orphansJson: null,
            },
            messages: [],
            blocks: [],
            deadRefs: [],
            refs: [],
            ccrEntries: [],
        };
        assert.equal(store.ingestSession(directInput), true);
        const directRaw = raw.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?").get("sess-direct-split") as { metadata_json: string };
        assert.ok(Buffer.byteLength(directRaw.metadata_json, "utf8") < 128);
        assert.deepEqual(JSON.parse(store.getMetadataJson("sess-direct-split")!), { title: "direct", foldAnchors: { x: "a".repeat(8192) } });
    } finally {
        raw.close();
        store.close();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("Wave 4.3: RED LINE #4 read-only startup performs zero writes on legacy unsplit DB, then writable open migrates idempotently", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w43-legacy-ro-"));
    const dbPath = path.join(dir, "index.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    try {
        // Synthesize a legacy pre-Wave-4.3 database: no session_cold_blobs table, bulky metadata inline
        const legacyMeta = buildBulkyMetadata(512);
        const seedDb = openSqliteDatabase(dbPath, "node:sqlite").db;
        try {
            migrateSchema(seedDb);
            seedDb.exec("DROP TABLE session_cold_blobs");
            seedDb.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES (?, 'active', 1000, 2000, 1, 1, '{}', '{"requests":5}', ?, '{}', '{}')`,
            ).run("legacy-active", JSON.stringify(legacyMeta));
            seedDb.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES (?, 'archived', 1000, 1500, 1, 1, '{}', '{"requests":2}', ?, '{}', '{}')`,
            ).run("legacy-archived", JSON.stringify(legacyMeta));
        } finally {
            seedDb.close();
        }

        const bytesBeforeRo = readFileSync(dbPath);
        assert.equal(existsSync(`${dbPath}.lock`), false);
        assert.equal(existsSync(`${dbPath}.chk`), false);

        // 1. Read-only open MUST NOT create session_cold_blobs, lockfiles, .chk, or mutate DB bytes
        const roStore = UnifiedStore.open(dbPath, undefined, { readOnly: true });
        try {
            const roRow = roStore.getSessionRow("legacy-active");
            assert.ok(roRow, "read-only open must load legacy unsplit row");
            assert.deepEqual(JSON.parse(roRow!.metadataJson), legacyMeta);
            assert.deepEqual(JSON.parse(roStore.getMetadataJson("legacy-active")!), legacyMeta);
            assert.equal(roStore.getColdBlobs("legacy-active"), null);
            const summaries = roStore.webSummaryRows();
            assert.ok(summaries.some((s) => s.sessionId === "legacy-active"));
        } finally {
            roStore.close();
        }

        assert.equal(existsSync(`${dbPath}.lock`), false, "read-only open must not create .lock");
        assert.equal(existsSync(`${dbPath}.chk`), false, "read-only open must not create .chk");
        assert.equal(existsSync(`${dbPath}-wal`), false, "read-only open must not create -wal");
        assert.equal(Buffer.compare(readFileSync(dbPath), bytesBeforeRo), 0, "read-only open must not modify index.db bytes");

        // Verify migrateLegacyColdBlobs itself is strictly no-op on a read-only connection
        const rawRo = openSqliteDatabase(dbPath, "node:sqlite", { readOnly: true }).db;
        try {
            rawRo.exec("PRAGMA query_only = ON");
            assert.deepEqual(migrateLegacyColdBlobs(rawRo), { migratedSessions: 0, migratedBlobs: 0 });
            const hasTable = rawRo.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_cold_blobs'").get();
            assert.equal(hasTable, undefined, "session_cold_blobs must still be absent after read-only inspection");
        } finally {
            rawRo.close();
        }

        // 2. Writable open idempotently creates session_cold_blobs and migrates legacy rows
        const rwStore = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
        try {
            const migratedRow = rwStore.getSessionRow("legacy-active");
            assert.ok(migratedRow);
            assert.deepEqual(JSON.parse(migratedRow!.metadataJson), legacyMeta);
            const coldBlobs = rwStore.getColdBlobs("legacy-active");
            assert.ok(coldBlobs && COLD_CACHE_LEDGER_LINES_KEY in coldBlobs);

            const inspect = openSqliteDatabase(dbPath, "node:sqlite", { readOnly: true }).db;
            try {
                const rawActive = inspect.prepare("SELECT metadata_json FROM sessions WHERE session_id = 'legacy-active'").get() as { metadata_json: string };
                const rawArch = inspect.prepare("SELECT metadata_json FROM sessions WHERE session_id = 'legacy-archived'").get() as { metadata_json: string };
                assert.ok(Buffer.byteLength(rawActive.metadata_json, "utf8") < 4096, "migrated active metadata_json must be < 4KB");
                assert.ok(Buffer.byteLength(rawArch.metadata_json, "utf8") < 4096, "migrated archived tombstone metadata_json must be < 4KB");
                const archColdCount = (inspect.prepare("SELECT COUNT(*) AS n FROM session_cold_blobs WHERE session_id = 'legacy-archived'").get() as { n: number }).n;
                assert.equal(archColdCount, 0, "archived tombstone must not accumulate cold blob rows");
            } finally {
                inspect.close();
            }
        } finally {
            rwStore.close();
        }

        // 3. Re-opening writable is strictly idempotent (zero rows re-migrated)
        const rwCheck = openSqliteDatabase(dbPath, "node:sqlite").db;
        try {
            assert.deepEqual(migrateLegacyColdBlobs(rwCheck), { migratedSessions: 0, migratedBlobs: 0 });
        } finally {
            rwCheck.close();
        }
        const rwAgain = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
        try {
            assert.deepEqual(JSON.parse(rwAgain.getMetadataJson("legacy-active")!), legacyMeta);
        } finally {
            rwAgain.close();
        }
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("Wave 4.3: delete, cascade, archive/restore, cross-connection cache invalidation, and compact clean up cold blobs consistently", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w43-lifecycle-"));
    const dbPath = path.join(dir, "index.db");
    const archiveDir = path.join(dir, "archive");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const storeA = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
    const storeB = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
    try {
        const meta1 = buildBulkyMetadata(256);
        storeA.ingestSession(planIngest(makeLegacySession("sess-arch", meta1)));
        storeA.ingestSession(planIngest(makeLegacySession("sess-del", meta1)));
        storeA.ingestSession(planIngest(makeLegacySession("sess-cascade", meta1)));

        // Cross-connection data_version invalidation for coldBlobCache
        assert.equal((JSON.parse(storeA.getMetadataJson("sess-arch")!) as Record<string, unknown>).title, "Wave 4.3 Hot Session");
        const updatedMeta = { ...meta1, foldAnchors: { updatedByB: true } };
        storeB.ingestSession(planIngest(makeLegacySession("sess-arch", updatedMeta, 1730000010000)));
        assert.deepEqual((JSON.parse(storeA.getMetadataJson("sess-arch")!) as Record<string, unknown>).foldAnchors, { updatedByB: true });

        // Archive -> clears cold blobs from DB, keeps slim tombstone, exports full metadata
        const archRes = storeA.archiveSession("sess-arch", { archiveDir });
        assert.equal(archRes.ok, true);
        assert.equal(storeA.getColdBlobs("sess-arch"), null);

        // Restore -> re-splits cold blobs into session_cold_blobs and restores exact metadata
        const restRes = storeA.restoreArchived("sess-arch", { archiveDir });
        assert.equal(restRes.ok, true);
        assert.deepEqual(JSON.parse(storeA.getMetadataJson("sess-arch")!), updatedMeta);
        assert.ok(storeA.getColdBlobs("sess-arch") !== null);

        // deleteSession -> clears all cold blobs
        storeA.deleteSession("sess-del");
        assert.equal(storeA.getColdBlobs("sess-del"), null);

        // Raw DELETE FROM sessions -> ON DELETE CASCADE removes cold blobs automatically
        const raw = openSqliteDatabase(dbPath, "node:sqlite").db;
        try {
            raw.exec("PRAGMA foreign_keys = ON");
            raw.prepare("DELETE FROM sessions WHERE session_id = 'sess-cascade'").run();
            const remaining = (raw.prepare("SELECT COUNT(*) AS n FROM session_cold_blobs WHERE session_id = 'sess-cascade'").get() as { n: number }).n;
            assert.equal(remaining, 0, "ON DELETE CASCADE must remove session_cold_blobs rows");

            // Inject a late unsplit legacy row + an orphan cold blob on archived session -> compactStorage cleans both
            raw.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES ('late-legacy', 'active', 1000, 2000, 1, 1, '{}', '{}', ?, '{}', '{}')`,
            ).run(JSON.stringify({ title: "late", ingestClean: { ids: ["m1", "m2"] } }));
            raw.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES ('arch-orphan', 'archived', 1000, 2000, 1, 1, '{}', '{}', '{}', '{}', '{}')`,
            ).run();
            raw.prepare("INSERT INTO session_cold_blobs (session_id, blob_key, value_json, updated_at) VALUES ('arch-orphan', 'ingestClean', '{}', 1000)").run();
        } finally {
            raw.close();
        }

        const compactRes = await storeA.compactStorageAsync({ vacuum: "none", batchSize: 50 });
        assert.equal(compactRes.coldBlobsMigrated, 1);
        assert.equal(compactRes.coldBlobsOrphansDeleted, 1);
        assert.deepEqual(JSON.parse(storeA.getMetadataJson("late-legacy")!), { title: "late", ingestClean: { ids: ["m1", "m2"] } });
        assert.equal(storeA.getColdBlobs("arch-orphan"), null);
    } finally {
        storeB.close();
        storeA.close();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("Wave 4.3: maintenance Worker offloads optimize/analyze/incremental_vacuum/integrity_check with zero event-loop stall and read-only safety", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w43-worker-"));
    const dbPath = path.join(dir, "index.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const store = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
    let storeClosed = false;
    try {
        // Seed sessions + compressible rows + zero-ref rows
        for (let i = 0; i < 8; i++) {
            store.ingestSession(planIngest(makeLegacySession(`w-sess-${i}`, buildBulkyMetadata(128))));
        }
        const raw = new DatabaseSync(dbPath);
        try {
            for (let i = 0; i < 40; i++) {
                const payload = `worker-maint-payload-${i}-`.repeat(200);
                const buf = Buffer.from(payload, "utf8");
                raw.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 0, 'sha256', ?)").run(
                    sha256Hex(payload),
                    buf.byteLength,
                    buf,
                );
            }
        } finally {
            raw.close();
        }

        // 1. Measure main-thread heartbeat while worker runs heavy maintenance + compact full VACUUM
        let ticks = 0;
        const ticker = setInterval(() => { ticks += 1; }, 10);
        let compactOut;
        let maintOut;
        try {
            compactOut = await store.compactStorageAsync({ batchSize: 10, vacuum: "full" });
            maintOut = await store.runMaintenanceInWorker({
                tasks: ["wal_checkpoint", "incremental_vacuum", "optimize", "analyze", "quick_check", "integrity_check", "cold_blob_split"],
                stepYieldMs: 10,
            });
        } finally {
            clearInterval(ticker);
        }

        assert.equal(compactOut.vacuumed, "full", "compactStorageAsync must complete worker full VACUUM");
        assert.equal(compactOut.zeroRefDeleted, 40);
        assert.equal(maintOut.ok, true, `maintenance worker failed: ${JSON.stringify(maintOut)}`);
        assert.equal(maintOut.aborted, false);
        assert.equal(maintOut.steps.length, 7);
        assert.ok(ticks >= 2, `main thread event loop must stay responsive during worker maintenance (ticks=${ticks})`);

        const incStep = maintOut.steps.find((s) => s.task === "incremental_vacuum")!;
        assert.equal(incStep.ok, true);
        assert.equal(incStep.skipped, true, "default auto_vacuum=0 reports skipped incremental_vacuum cleanly");
        assert.equal(incStep.skippedReason, "auto_vacuum_disabled");

        const icStep = maintOut.steps.find((s) => s.task === "integrity_check")!;
        assert.equal(icStep.ok, true);
        assert.equal(icStep.detail, "ok");

        // 2. Verify incremental_vacuum reclaims freelist pages when auto_vacuum=INCREMENTAL (2)
        const incDbPath = path.join(dir, "incremental.db");
        const incDb = new DatabaseSync(incDbPath);
        try {
            incDb.exec("PRAGMA auto_vacuum = INCREMENTAL");
            incDb.exec("PRAGMA journal_mode = WAL");
            incDb.exec("CREATE TABLE junk (id INTEGER PRIMARY KEY, body TEXT)");
            const ins = incDb.prepare("INSERT INTO junk (body) VALUES (?)");
            incDb.exec("BEGIN");
            for (let i = 0; i < 120; i++) ins.run("x".repeat(4096));
            incDb.exec("COMMIT");
            incDb.exec("DELETE FROM junk");
            const beforeFl = Number((incDb.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count);
            assert.ok(beforeFl > 20, `expected freelist pages > 20, got ${beforeFl}`);
        } finally {
            incDb.close();
        }
        const incRes = await runSqliteMaintenanceInWorker(incDbPath, {
            tasks: ["incremental_vacuum"],
            incrementalVacuumPages: 64,
            incrementalVacuumMaxChunks: 8,
            stepYieldMs: 0,
        });
        assert.equal(incRes.ok, true);
        const step = incRes.steps[0]!;
        assert.equal(step.skipped, undefined);
        assert.ok((step.stats?.freelistAfter ?? 9999) < (step.stats?.freelistBefore ?? 0), "incremental_vacuum must shrink freelist_count");

        // 3. Read-only worker checks (quick_check + integrity_check) must not mutate DB bytes
        store.close();
        storeClosed = true;
        const bytesSnap = readFileSync(dbPath);
        const roCheck = await runSqliteMaintenanceInWorker(dbPath, {
            tasks: ["quick_check", "integrity_check"],
            stepYieldMs: 0,
        });
        assert.equal(roCheck.ok, true);
        assert.equal(Buffer.compare(readFileSync(dbPath), bytesSnap), 0, "read-only worker checks must not modify DB file");
        assert.equal(hasMaintenanceWorkerInflight(dbPath), false);
    } finally {
        if (!storeClosed) store.close();
        await drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 2_000 });
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("Wave 4.3: maintenance Worker tolerates transient SQLITE_BUSY contention and drains cleanly on AbortSignal / shutdown", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w43-busy-drain-"));
    const sessionsDir = path.join(dir, "sessions");
    const dbPath = path.join(sessionsDir, "index.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const sessionStore = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
    try {
        // Seed a session so index.db exists and has rows
        sessionStore.setKv("wave43", "probe", { ok: true });

        // 1. Transient SQLITE_BUSY tolerance: hold BEGIN IMMEDIATE write lock for ~140ms while worker runs analyze/optimize
        const blocker = new DatabaseSync(dbPath);
        let releaseTimer: ReturnType<typeof setTimeout> | undefined;
        let busyRes;
        try {
            blocker.exec("BEGIN IMMEDIATE");
            blocker.prepare("INSERT OR REPLACE INTO kv_store (namespace, key, value_json, updated_at) VALUES ('wave43', 'lock', '1', 1)").run();
            releaseTimer = setTimeout(() => {
                try { blocker.exec("COMMIT"); } catch { /* ignore */ }
            }, 140);
            busyRes = await runSqliteMaintenanceInWorker(dbPath, {
                tasks: ["analyze", "optimize"],
                busyTimeoutMs: 25,
                retryBaseDelayMs: 30,
                maxBusyRetries: 8,
                stepYieldMs: 0,
            });
        } finally {
            if (releaseTimer) clearTimeout(releaseTimer);
            try { blocker.exec("ROLLBACK"); } catch { /* already committed */ }
            blocker.close();
        }
        assert.equal(busyRes.ok, true, `worker must recover from transient SQLITE_BUSY: ${JSON.stringify(busyRes)}`);
        assert.ok(busyRes.totalBusyRetries >= 1, `expected >=1 BUSY retry, got ${busyRes.totalBusyRetries}`);

        // 2. Cooperative cancellation via AbortController wakes worker promptly and leaves zero leaked handles
        const ac = new AbortController();
        const cancelPromise = runSqliteMaintenanceInWorker(dbPath, {
            tasks: ["wal_checkpoint", "optimize", "analyze", "quick_check", "integrity_check"],
            stepYieldMs: 400,
            signal: ac.signal,
        });
        setTimeout(() => ac.abort(), 80);
        const tCancel = Date.now();
        const cancelRes = await cancelPromise;
        const cancelElapsed = Date.now() - tCancel;
        assert.equal(cancelRes.aborted, true, `expected aborted=true, got ${JSON.stringify(cancelRes)}`);
        assert.ok(cancelElapsed < 2000, `cooperative abort should return quickly, took ${cancelElapsed}ms`);
        assert.equal(hasMaintenanceWorkerInflight(dbPath), false);

        // 3. SessionStore.unifiedMaintenanceAsync mutual exclusion + graceful shutdown drain via requestCompactAbortAndWait
        const maintPromise = sessionStore.unifiedMaintenanceAsync({
            tasks: ["wal_checkpoint", "optimize", "quick_check", "integrity_check"],
            stepYieldMs: 300,
        });
        // Concurrent backup/maintenance while active must be rejected with inProgress=true
        const conflict = await sessionStore.unifiedMaintenanceAsync({ tasks: ["quick_check"] });
        assert.equal(conflict.ok, false);
        assert.equal(conflict.inProgress, true);

        const tShutdown = Date.now();
        await sessionStore.requestCompactAbortAndWait(5_000);
        sessionStore.closeStorage();
        const maintOut = await maintPromise;
        assert.ok(Date.now() - tShutdown < 3000, "graceful shutdown drain must settle promptly");
        assert.equal(hasMaintenanceWorkerInflight(dbPath), false, "no worker may remain in flight after shutdown drain");
        assert.ok(
            maintOut.aborted === true || maintOut.ok === true,
            `maintenance must either finish cleanly or abort cleanly on shutdown, got ${JSON.stringify(maintOut)}`,
        );

        const qc = verifySqliteBackupQuickCheck(dbPath);
        assert.equal(qc.ok, true, `index.db must stay intact after worker abort + close: ${qc.detail}`);
    } finally {
        await sessionStore.closeQuietlyAsync();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("Wave 4.3: splitMetadataJson handles empty, corrupt, and partial-cacheLedger inputs safely", () => {
    assert.deepEqual(splitMetadataJson("{}"), { hotMetadataJson: "{}", coldBlobs: {}, didSplit: false });
    assert.deepEqual(splitMetadataJson("{corrupt json"), { hotMetadataJson: "{corrupt json", coldBlobs: {}, didSplit: false });
    assert.deepEqual(splitMetadataJson("[1,2,3]"), { hotMetadataJson: "[1,2,3]", coldBlobs: {}, didSplit: false });
    const onlyLines = splitMetadataJson(JSON.stringify({ cacheLedger: { lines: [{ turn: 1 }] } }));
    assert.equal(onlyLines.didSplit, true);
    assert.deepEqual(JSON.parse(onlyLines.hotMetadataJson), { cacheLedger: {} });
    assert.deepEqual(JSON.parse(onlyLines.coldBlobs[COLD_CACHE_LEDGER_LINES_KEY]!), [{ turn: 1 }]);
});

test("Wave 4.3: hot-column split prevents multi-MB overflow page amplification on repeated updated_at saves", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w43-wa-"));
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const splitDbPath = path.join(dir, "split.db");
    const unsplitDbPath = path.join(dir, "unsplit.db");
    try {
        const bulkyMeta = buildBulkyMetadata(2048);
        const bulkyMetaJson = JSON.stringify(bulkyMeta);
        assert.ok(Buffer.byteLength(bulkyMetaJson, "utf8") > 300_000);

        // Split store: repeated hot updates touch only compact single-page sessions row
        let splitWalBytes = 0;
        const splitStore = UnifiedStore.open(splitDbPath, undefined, { backgroundIntegrity: false });
        try {
            splitStore.ingestSession(planIngest(makeLegacySession("wa-1", bulkyMeta, 1000)));
            const dbCheck = new DatabaseSync(splitDbPath, { readOnly: true });
            try {
                const pageSize = Number((dbCheck.prepare("PRAGMA page_size").get() as { page_size: number }).page_size);
                const rowLen = Number(
                    (dbCheck.prepare(
                        "SELECT length(CAST(meta_json AS BLOB)) + length(CAST(stats_json AS BLOB)) + length(CAST(metadata_json AS BLOB)) + length(CAST(kstate_json AS BLOB)) + length(CAST(tail_json AS BLOB)) AS total FROM sessions WHERE session_id = 'wa-1'",
                    ).get() as { total: number }).total,
                );
                assert.ok(rowLen < pageSize, `entire hot sessions payload (${rowLen}B) must fit inside one ${pageSize}B SQLite page`);
            } finally {
                dbCheck.close();
            }
            // Disable autocheckpoint during the 15-turn window so WAL size reflects exact cumulative frame writes
            const ck1 = new DatabaseSync(splitDbPath);
            try { ck1.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get(); } finally { ck1.close(); }
            (splitStore as unknown as { db: { exec(s: string): void } }).db.exec("PRAGMA wal_autocheckpoint = 0");
            for (let i = 1; i <= 15; i++) {
                // Realistic hot-metadata churn: length-varying hot field near the start of metadata_json
                const nextMeta = { ...bulkyMeta, rawInputTokens: 100_000 + i, turnNote: "x".repeat(i) };
                splitStore.ingestSession(planIngest(makeLegacySession("wa-1", nextMeta, 1000 + i * 1000)));
            }
            splitWalBytes = existsSync(`${splitDbPath}-wal`) ? readFileSync(`${splitDbPath}-wal`).byteLength : 0;
        } finally {
            splitStore.close();
        }

        // Unsplit baseline: updating hot fields inside an unsplit 350KB metadata_json 15 times
        // shifts the overflow payload byte offset and rewrites the full overflow chain on every save.
        const unsplitDb = openSqliteDatabase(unsplitDbPath, "node:sqlite").db;
        try {
            unsplitDb.exec("PRAGMA journal_mode = WAL");
            migrateSchema(unsplitDb);
            unsplitDb.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES ('wa-1', 'active', 1000, 1000, 1, 1, '{}', '{}', ?, '{}', '{}')`,
            ).run(bulkyMetaJson);
            unsplitDb.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
            unsplitDb.exec("PRAGMA wal_autocheckpoint = 0");
            const upd = unsplitDb.prepare("UPDATE sessions SET updated_at = ?, metadata_json = ? WHERE session_id = 'wa-1'");
            for (let i = 1; i <= 15; i++) {
                const nextUnsplit = JSON.stringify({ turnNote: "x".repeat(i), ...bulkyMeta, rawInputTokens: 100_000 + i });
                upd.run(1000 + i * 1000, nextUnsplit);
            }
            const unsplitWalBytes = existsSync(`${unsplitDbPath}-wal`) ? readFileSync(`${unsplitDbPath}-wal`).byteLength : 0;
            // Unsplit WAL grows by ~15 * 350KB (>4MB); split WAL touches only single-page hot rows (<300KB).
            assert.ok(
                unsplitWalBytes > 3_000_000,
                `expected unsplit baseline WAL amplification > 3MB across 15 updates, got ${unsplitWalBytes}B`,
            );
            assert.ok(
                splitWalBytes > 0 && splitWalBytes < unsplitWalBytes / 8,
                `expected split WAL (${splitWalBytes}B) to be < 12.5% of unsplit WAL (${unsplitWalBytes}B)`,
            );
        } finally {
            unsplitDb.close();
        }
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("Wave 4.3 (#1): TOCTOU-safe cold-blob migration preserves concurrent hot updates & archives without retry double-counting", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w43-toctou-"));
    const dbPath = path.join(dir, "index.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    try {
        // 1. Direct migrateLegacyColdBlobs TOCTOU test: mutate row via separate handle between candidate scan and transaction()
        const db1 = openSqliteDatabase(dbPath, "node:sqlite").db;
        const writer = new DatabaseSync(dbPath);
        try {
            db1.exec("PRAGMA journal_mode = WAL");
            migrateSchema(db1);
            const initialMeta = JSON.stringify({ title: "old-title", rawInputTokens: 100, foldAnchors: { a: 1 } });
            db1.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES ('toctou-1', 'active', 1000, 1000, 1, 1, '{}', '{}', ?, '{}', '{}')`,
            ).run(initialMeta);
            db1.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES ('toctou-arch', 'active', 1000, 1000, 1, 1, '{}', '{}', ?, '{}', '{}')`,
            ).run(initialMeta);

            let injected = false;
            const wrappedDb = {
                prepare: db1.prepare.bind(db1),
                transaction<T>(fn: () => T): T {
                    if (!injected) {
                        injected = true;
                        // Commit a concurrent hot-field update on toctou-1 AND archive toctou-arch AFTER candidate scan
                        const updatedMeta = JSON.stringify({
                            title: "fresh-concurrent-title",
                            rawInputTokens: 999,
                            conflictEvents: [{ kind: "keep" }],
                            foldAnchors: { a: 1, b: 2 },
                        });
                        writer.prepare("UPDATE sessions SET metadata_json = ?, updated_at = 5000 WHERE session_id = 'toctou-1'").run(updatedMeta);
                        writer.prepare("UPDATE sessions SET status = 'archived', updated_at = 5000 WHERE session_id = 'toctou-arch'").run();
                    }
                    return db1.transaction(fn);
                },
            };
            const mig = migrateLegacyColdBlobs(wrappedDb);
            assert.equal(mig.migratedSessions, 2);
            assert.equal(mig.migratedBlobs, 1, "only active session inserts cold blob; concurrently archived sibling does not");

            const hotRow = db1.prepare("SELECT metadata_json FROM sessions WHERE session_id = 'toctou-1'").get() as { metadata_json: string };
            const hot = JSON.parse(hotRow.metadata_json) as Record<string, unknown>;
            assert.equal(hot.title, "fresh-concurrent-title", "concurrent hot title must survive migration");
            assert.equal(hot.rawInputTokens, 999, "concurrent hot counter must survive migration");
            assert.deepEqual(hot.conflictEvents, [{ kind: "keep" }]);
            assert.equal("foldAnchors" in hot, false);

            const coldRow = db1.prepare("SELECT value_json FROM session_cold_blobs WHERE session_id = 'toctou-1' AND blob_key = 'foldAnchors'").get() as { value_json: string };
            assert.deepEqual(JSON.parse(coldRow.value_json), { a: 1, b: 2 });
            const archCold = (db1.prepare("SELECT COUNT(*) AS n FROM session_cold_blobs WHERE session_id = 'toctou-arch'").get() as { n: number }).n;
            assert.equal(archCold, 0, "concurrently archived session must have zero cold blobs inserted");

            // 2. Worker cold_blob_split under concurrent BEGIN IMMEDIATE lock + hot update:
            //    verify hot update is preserved AND counts are not double-counted after BUSY retry.
            db1.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES ('toctou-worker', 'active', 1000, 1000, 1, 1, '{}', '{}', ?, '{}', '{}')`,
            ).run(initialMeta);

            writer.exec("BEGIN IMMEDIATE");
            writer.prepare("UPDATE sessions SET metadata_json = ?, updated_at = 9000 WHERE session_id = 'toctou-worker'").run(
                JSON.stringify({ title: "worker-concurrent-win", rawInputTokens: 777, ingestClean: { ids: ["m9"] } }),
            );
            const relTimer = setTimeout(() => {
                try { writer.exec("COMMIT"); } catch { /* ignore */ }
            }, 120);
            let wRes;
            try {
                wRes = await runSqliteMaintenanceInWorker(dbPath, {
                    tasks: ["cold_blob_split"],
                    busyTimeoutMs: 25,
                    retryBaseDelayMs: 30,
                    maxBusyRetries: 8,
                    stepYieldMs: 0,
                });
            } finally {
                clearTimeout(relTimer);
                try { writer.exec("ROLLBACK"); } catch { /* committed */ }
            }
            assert.equal(wRes.ok, true, `worker cold_blob_split failed: ${JSON.stringify(wRes)}`);
            const step = wRes.steps[0]!;
            assert.equal(step.stats?.migratedSessions, 1, "migratedSessions must be exact (no retry double-count)");
            assert.equal(step.stats?.migratedBlobs, 1, "migratedBlobs must be exact (no retry double-count)");

            const wHot = JSON.parse(
                (db1.prepare("SELECT metadata_json FROM sessions WHERE session_id = 'toctou-worker'").get() as { metadata_json: string }).metadata_json,
            ) as Record<string, unknown>;
            assert.equal(wHot.title, "worker-concurrent-win");
            assert.equal(wHot.rawInputTokens, 777);
            const wCold = db1.prepare("SELECT value_json FROM session_cold_blobs WHERE session_id = 'toctou-worker' AND blob_key = 'ingestClean'").get() as { value_json: string };
            assert.deepEqual(JSON.parse(wCold.value_json), { ids: ["m9"] });
        } finally {
            writer.close();
            db1.close();
        }
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("Wave 4.3 (#2 & #3): blocked TRUNCATE checkpoint retries honestly, read-only/:memory: guards refuse writes, Windows path-norm & flushAll drain workers", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w43-guards-"));
    const sessionsDir = path.join(dir, "sessions");
    const dbPath = path.join(sessionsDir, "index.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");

    // 1. :memory: and empty dbPath must be rejected cleanly without spawning a worker
    const memRes = await runSqliteMaintenanceInWorker(":memory:", { tasks: ["optimize"] });
    assert.equal(memRes.ok, false);
    assert.match(memRes.error ?? "", /:memory:/i);
    const emptyRes = await runSqliteMaintenanceInWorker("   ", { tasks: ["quick_check"] });
    assert.equal(emptyRes.ok, false);

    const store = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
    let storeClosed = false;
    try {
        store.ingestSession(planIngest(makeLegacySession("g-sess", buildBulkyMetadata(32))));
        store.close();
        storeClosed = true;

        // 2. RED LINE #4: Read-only UnifiedStore handle refuses writable worker tasks, allows read-only checks
        const bytesBefore = readFileSync(dbPath);
        const roStore = UnifiedStore.open(dbPath, undefined, { readOnly: true });
        try {
            const refused = await roStore.runMaintenanceInWorker({ tasks: ["optimize"] });
            assert.equal(refused.ok, false);
            assert.match(refused.error ?? "", /read-only/i);

            const allowed = await roStore.runMaintenanceInWorker({ tasks: ["quick_check", "integrity_check"], stepYieldMs: 0 });
            assert.equal(allowed.ok, true);
        } finally {
            roStore.close();
        }
        assert.equal(Buffer.compare(readFileSync(dbPath), bytesBefore), 0, "read-only handle must never mutate DB");

        // 3. full_vacuum with blocked PRAGMA wal_checkpoint(TRUNCATE):
        //    Hold a read snapshot on a stale WAL generation so TRUNCATE returns busy=1.
        const reader = new DatabaseSync(dbPath);
        try {
            reader.exec("BEGIN DEFERRED");
            reader.prepare("SELECT COUNT(*) FROM sessions").get();
            const blockedRes = await runSqliteMaintenanceInWorker(dbPath, {
                tasks: ["full_vacuum"],
                allowTruncateCheckpoint: true,
                busyTimeoutMs: 25,
                retryBaseDelayMs: 20,
                maxBusyRetries: 2,
                stepYieldMs: 0,
            });
            assert.equal(blockedRes.ok, false, "blocked TRUNCATE must not falsely report ok=true");
            assert.ok(blockedRes.steps[0]!.busyRetries >= 1, "blocked TRUNCATE must retry");
            assert.match(blockedRes.steps[0]!.error ?? "", /SQLITE_BUSY|blocked/i);

            // Now release the reader mid-retry -> must recover and report truncated=1
            const releaseTimer = setTimeout(() => {
                try { reader.exec("COMMIT"); } catch { /* ignore */ }
            }, 260);
            let recoveredRes;
            try {
                recoveredRes = await runSqliteMaintenanceInWorker(dbPath, {
                    tasks: ["full_vacuum"],
                    allowTruncateCheckpoint: true,
                    busyTimeoutMs: 25,
                    retryBaseDelayMs: 25,
                    maxBusyRetries: 8,
                    stepYieldMs: 0,
                });
            } finally {
                clearTimeout(releaseTimer);
            }
            assert.equal(recoveredRes.ok, true, `expected TRUNCATE recovery once reader released: ${JSON.stringify(recoveredRes)}`);
            assert.equal(recoveredRes.steps[0]!.stats?.truncated, 1);
            assert.ok(recoveredRes.steps[0]!.busyRetries >= 1);
        } finally {
            try { reader.exec("ROLLBACK"); } catch { /* committed */ }
            reader.close();
        }

        // 4. Windows/POSIX path normalization: mixed slashes & drive-letter case match the same active worker
        const altPath = process.platform === "win32"
            ? dbPath.replace(/\\/g, "/").replace(/^[A-Za-z]:/, (m) => (m[0] === m[0]!.toUpperCase() ? m.toLowerCase() : m.toUpperCase()))
            : `${path.dirname(dbPath)}/./${path.basename(dbPath)}`;
        const normPromise = runSqliteMaintenanceInWorker(altPath, {
            tasks: ["quick_check", "integrity_check", "quick_check"],
            stepYieldMs: 350,
        });
        assert.equal(hasMaintenanceWorkerInflight(dbPath), true, "normalized path lookup must match active worker");
        const drained = await drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 3_000 });
        const normRes = await normPromise;
        assert.equal(drained.drained, 1);
        assert.equal(drained.timedOut, 0);
        assert.equal(normRes.aborted, true);
        assert.equal(hasMaintenanceWorkerInflight(dbPath), false);

        // 5. SessionStore.flushAll() drains in-flight maintenance workers before closing shadow
        const sessionStore = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
        try {
            const mPromise = sessionStore.unifiedMaintenanceAsync({
                tasks: ["wal_checkpoint", "optimize", "quick_check", "integrity_check"],
                stepYieldMs: 350,
            });
            await sessionStore.flushAll();
            const mOut = await mPromise;
            assert.equal(hasMaintenanceWorkerInflight(dbPath), false, "flushAll must drain maintenance workers before close");
            assert.ok(mOut.aborted === true || mOut.ok === true);
            assert.equal(verifySqliteBackupQuickCheck(dbPath).ok, true);
        } finally {
            await sessionStore.closeQuietlyAsync();
        }
    } finally {
        if (!storeClosed) store.close();
        await drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 2_000 });
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("SW-2: reading an unsplit legacy session then compacting on the same connection clears coldBlobCache so cold blobs stay intact", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sw2-cache-"));
    const dbPath = path.join(dir, "index.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const store = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
    try {
        const metaSync = { title: "legacy-sync", foldAnchors: { m1: { blockId: "b1" } }, ingestClean: { ids: ["m1", "m2"] } };
        const metaAsync = { title: "legacy-async", foldAnchors: { m2: { blockId: "b2" } }, cacheLedger: { agg: { turns: 3 }, lines: [{ turn: 1 }, { turn: 2 }] } };

        const raw = new DatabaseSync(dbPath);
        try {
            const ins = raw.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES (?, 'active', 1000, 2000, 1, 1, '{}', '{}', ?, '{}', '{}')`,
            );
            ins.run("legacy-sync-sess", JSON.stringify(metaSync));
            ins.run("legacy-async-sess", JSON.stringify(metaAsync));
        } finally {
            raw.close();
        }

        // Prime coldBlobCache with {} by reading both unsplit rows through the SAME UnifiedStore handle
        assert.deepEqual(JSON.parse(store.getMetadataJson("legacy-sync-sess")!), metaSync);
        assert.deepEqual(JSON.parse(store.getSessionRow("legacy-async-sess")!.metadataJson), metaAsync);

        // 1. Sync compactStorage migrates legacy rows on the same connection
        const syncRes = store.compactStorage({ vacuum: "none", batchSize: 50 });
        assert.equal(syncRes.coldBlobsMigrated, 2);
        assert.deepEqual(JSON.parse(store.getMetadataJson("legacy-sync-sess")!), metaSync);
        assert.deepEqual(JSON.parse(store.getSessionRow("legacy-sync-sess")!.metadataJson), metaSync);
        assert.ok(store.getColdBlobs("legacy-sync-sess")?.foldAnchors);

        // 2. Inject another unsplit legacy row, read to prime {} in coldBlobCache, then run compactStorageAsync
        const raw2 = new DatabaseSync(dbPath);
        try {
            raw2.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES ('legacy-async-2', 'active', 1000, 3000, 1, 1, '{}', '{}', ?, '{}', '{}')`,
            ).run(JSON.stringify(metaAsync));
        } finally {
            raw2.close();
        }
        assert.deepEqual(JSON.parse(store.getMetadataJson("legacy-async-2")!), metaAsync);
        const asyncRes = await store.compactStorageAsync({ vacuum: "none", batchSize: 50 });
        assert.equal(asyncRes.coldBlobsMigrated, 1);
        assert.deepEqual(JSON.parse(store.getMetadataJson("legacy-async-2")!), metaAsync);
        assert.deepEqual(JSON.parse(store.getSessionRow("legacy-async-2")!.metadataJson), metaAsync);
        assert.ok(store.getColdBlobs("legacy-async-2")?.[COLD_CACHE_LEDGER_LINES_KEY]);
    } finally {
        store.close();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("SW-1: backup worker honors abort guards, drains cleanly on shutdown/flushAll/closeQuietlyAsync, and cleans up partial backup targets", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sw1-backup-abort-"));
    const sessionsDir = path.join(dir, "sessions");
    const dbPath = path.join(sessionsDir, "index.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const sessionStore = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
    try {
        sessionStore.setKv("sw1", "seed", { ok: true });
        // Populate enough payload so VACUUM INTO takes a measurable window while remaining fast
        const raw = new DatabaseSync(dbPath);
        try {
            const ins = raw.prepare("INSERT OR IGNORE INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)");
            raw.exec("BEGIN");
            for (let i = 0; i < 60; i++) {
                const text = `sw1-backup-payload-${i}-` + "z".repeat(16_384);
                const buf = Buffer.from(text, "utf8");
                ins.run(sha256Hex(text), buf.byteLength, buf);
            }
            raw.exec("COMMIT");
        } finally {
            raw.close();
        }

        // 1. Pre-aborted AbortSignal rejects immediately without creating target
        const acPre = new AbortController();
        acPre.abort();
        const preTarget = path.join(dir, "pre-aborted.db");
        await assert.rejects(
            () => runVacuumBackupInWorker(dbPath, preTarget, 10_000, { signal: acPre.signal }),
            /aborted/i,
        );
        assert.equal(existsSync(preTarget), false);
        assert.equal(hasBackupWorkerInflight(dbPath), false);

        // 2. Active backup worker aborted via abortAndDrainBackupWorkers terminates cleanly and removes partial target
        const liveTarget = path.join(dir, "live-aborted.db");
        const workerRun = runVacuumBackupInWorker(dbPath, liveTarget, 30_000).catch((e) => e as Error);
        const drained = await abortAndDrainBackupWorkers(dbPath, 5_000);
        const workerOut = await workerRun;
        assert.equal(drained.timedOut, 0);
        assert.equal(hasBackupWorkerInflight(dbPath), false);
        if (workerOut instanceof Error) {
            assert.match(workerOut.message, /aborted/i);
            assert.equal(existsSync(liveTarget), false, "aborted backup must clean up partial destination file");
        }

        // 3. SessionStore shutdown abort: requestCompactAbortAndWait drains active unifiedBackupAsync & blocks subsequent starts
        const shutdownTarget = path.join(dir, "shutdown-backup.db");
        const bPromise = sessionStore.unifiedBackupAsync(shutdownTarget);
        await sessionStore.requestCompactAbortAndWait(5_000);
        const bRes = await bPromise;
        assert.equal(hasBackupWorkerInflight(dbPath), false, "no backup worker may survive requestCompactAbortAndWait");
        if (!bRes.ok) {
            assert.equal(existsSync(shutdownTarget), false, "aborted unifiedBackupAsync must not leave partial target");
        }

        const afterAbort = await sessionStore.unifiedBackupAsync(path.join(dir, "after-abort.db"));
        assert.equal(afterAbort.ok, false);
        assert.match(afterAbort.error ?? "", /aborted|shutdown/i);

        // 4. Separate SessionStore: flushAll() drains any active backup worker before closing shadow
        const storeForFlush = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
        try {
            const flushTarget = path.join(dir, "flush-backup.db");
            const fbPromise = storeForFlush.unifiedBackupAsync(flushTarget);
            await storeForFlush.flushAll();
            const fbRes = await fbPromise;
            assert.equal(hasBackupWorkerInflight(dbPath), false, "flushAll must drain backup workers before close");
            if (!fbRes.ok) {
                assert.equal(existsSync(flushTarget), false, "backup aborted by flushAll must clean partial target");
            }
        } finally {
            await storeForFlush.closeQuietlyAsync();
        }
        assert.equal(verifySqliteBackupQuickCheck(dbPath).ok, true);
    } finally {
        await sessionStore.closeQuietlyAsync();
        await abortAndDrainBackupWorkers(dbPath, 2_000);
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("SW-4: unifiedGc, sync unifiedCompact, and unifiedRestoreArchived enforce mutual exclusion with active maintenance/backup", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sw4-mutex-"));
    const sessionsDir = path.join(dir, "sessions");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const sessionStore = new SessionStore({ dir: sessionsDir, enabled: true, debounceMs: 0, backgroundIntegrity: false });
    try {
        sessionStore.setKv("sw4", "probe", { ok: true });
        const maintPromise = sessionStore.unifiedMaintenanceAsync({
            tasks: ["quick_check", "integrity_check", "quick_check"],
            stepYieldMs: 300,
        });

        // While maintenance worker is active, gc / sync compact / restore must all refuse cleanly
        assert.equal(sessionStore.unifiedGc({ archiveAfterDays: 0 }), null);
        const compactConflict = sessionStore.unifiedCompact({ vacuum: "none" });
        assert.equal(compactConflict.ok, false);
        assert.equal(compactConflict.inProgress, true);
        const restoreConflict = sessionStore.unifiedRestoreArchived("nonexistent-session");
        assert.ok(restoreConflict);
        assert.equal(restoreConflict.ok, false);
        assert.match(restoreConflict.reason ?? "", /in progress/i);

        await sessionStore.requestCompactAbortAndWait(5_000);
        await maintPromise;

        // Also verify HTTP admin route lock: POST /__bili/storage/backup holds runWithStorageMaintLock,
        // blocking concurrent POST /__bili/storage/gc and POST /__bili/storage/restore with HTTP 409.
        const prevGlobalStore = getStore();
        let releaseBackup!: () => void;
        let backupEntered!: () => void;
        const backupEnteredP = new Promise<void>((r) => { backupEntered = r; });
        const backupGate = new Promise<void>((r) => { releaseBackup = r; });
        const mockStore = Object.assign(Object.create(Object.getPrototypeOf(sessionStore)), sessionStore, {
            replicasAvailable: () => true,
            hasPending: () => false,
            unifiedBackupAsync: async () => {
                backupEntered();
                await backupGate;
                return { ok: true, path: path.join(dir, "mock-backup.db"), bytes: 128 };
            },
        });
        _setStoreForTest(mockStore);
        try {
            const adminCtx = {
                opts: { host: "127.0.0.1", port: 8787 },
                log: () => {},
                instanceId: "test-sw4",
                instanceStartedAt: Date.now(),
                proxyWatchers: new Set<number>(),
                initialWatcherPid: null,
                bootReady: () => true,
            } as unknown as Parameters<typeof handleAdminRoute>[2];
            const callAdmin = async (url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
                const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
                    method: "POST",
                    url,
                    headers: { host: "127.0.0.1:8787", "content-type": "application/json" },
                    socket: { remoteAddress: "127.0.0.1" },
                });
                let status = 0;
                let text = "";
                const res = {
                    writeHead(s: number) { status = s; return this; },
                    end(chunk?: string | Buffer) { text = typeof chunk === "string" ? chunk : String(chunk ?? ""); },
                };
                await handleAdminRoute(
                    req as unknown as Parameters<typeof handleAdminRoute>[0],
                    res as unknown as Parameters<typeof handleAdminRoute>[1],
                    adminCtx,
                );
                return { status, json: JSON.parse(text) as Record<string, unknown> };
            };

            const backupCall = callAdmin("/__bili/storage/backup", {});
            await backupEnteredP;
            const gcWhileBackup = await callAdmin("/__bili/storage/gc", {});
            const restoreWhileBackup = await callAdmin("/__bili/storage/restore", { sessionId: "s-locked" });
            assert.equal(gcWhileBackup.status, 409, "POST /__bili/storage/gc must return 409 during active backup");
            assert.equal(gcWhileBackup.json.inProgress, true);
            assert.equal(restoreWhileBackup.status, 409, "POST /__bili/storage/restore must return 409 during active backup");
            assert.equal(restoreWhileBackup.json.inProgress, true);

            releaseBackup();
            const backupDone = await backupCall;
            assert.equal(backupDone.status, 200);
            assert.equal(backupDone.json.ok, true);
        } finally {
            releaseBackup?.();
            _setStoreForTest(prevGlobalStore);
        }
    } finally {
        await sessionStore.closeQuietlyAsync();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});

test("SW-5: worker full_vacuum converts legacy auto_vacuum = 2 (INCREMENTAL) databases to 0 (NONE)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sw5-autovac-"));
    const dbPath = path.join(dir, "legacy-inc.db");
    try {
        const db = new DatabaseSync(dbPath);
        try {
            db.exec("PRAGMA auto_vacuum = INCREMENTAL");
            db.exec("PRAGMA journal_mode = WAL");
            db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT)");
            db.prepare("INSERT INTO items (body) VALUES (?)").run("x".repeat(8192));
            assert.equal(
                Number((db.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum),
                2,
                "precondition: DB header starts at auto_vacuum = 2",
            );
        } finally {
            db.close();
        }

        const res = await runSqliteMaintenanceInWorker(dbPath, {
            tasks: ["full_vacuum"],
            allowTruncateCheckpoint: true,
            stepYieldMs: 0,
        });
        assert.equal(res.ok, true, `full_vacuum failed: ${JSON.stringify(res)}`);

        const check = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const afterMode = Number((check.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum);
            assert.equal(afterMode, 0, "worker full_vacuum must convert auto_vacuum=2 to 0 per #8215");
        } finally {
            check.close();
        }
    } finally {
        await drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 2_000 });
        rmBestEffort(dir);
    }
});

test("SW-6: cold-blob migration preserves newer inline blobs over stale cold rows on downgrade->write->re-upgrade (both direct and worker)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sw6-upsert-"));
    const dbPath = path.join(dir, "index.db");
    try {
        const db = openSqliteDatabase(dbPath, "node:sqlite").db;
        try {
            db.exec("PRAGMA journal_mode = WAL");
            migrateSchema(db);
            const insSess = db.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES (?, 'active', 1000, ?, 1, 1, '{}', '{}', ?, '{}', '{}')`,
            );
            const insCold = db.prepare(
                "INSERT INTO session_cold_blobs (session_id, blob_key, value_json, updated_at) VALUES (?, ?, ?, ?)",
            );

            // Direct path: newer T2=2000 overwrites stale T1=1000; stale T0=500 does NOT overwrite newer T1=1000
            insSess.run("sess-newer", 2000, JSON.stringify({ title: "newer", foldAnchors: { rev: "t2-fresh" } }));
            insCold.run("sess-newer", "foldAnchors", JSON.stringify({ rev: "t1-stale" }), 1000);

            insSess.run("sess-older", 500, JSON.stringify({ title: "older", foldAnchors: { rev: "t0-stale" } }));
            insCold.run("sess-older", "foldAnchors", JSON.stringify({ rev: "t1-newer" }), 1000);

            const mig = migrateLegacyColdBlobs(db);
            assert.equal(mig.migratedSessions, 2);

            const newerRow = db.prepare("SELECT value_json, updated_at FROM session_cold_blobs WHERE session_id = 'sess-newer' AND blob_key = 'foldAnchors'").get() as { value_json: string; updated_at: number };
            assert.deepEqual(JSON.parse(newerRow.value_json), { rev: "t2-fresh" });
            assert.equal(newerRow.updated_at, 2000);

            const olderRow = db.prepare("SELECT value_json, updated_at FROM session_cold_blobs WHERE session_id = 'sess-older' AND blob_key = 'foldAnchors'").get() as { value_json: string; updated_at: number };
            assert.deepEqual(JSON.parse(olderRow.value_json), { rev: "t1-newer" });
            assert.equal(olderRow.updated_at, 1000);

            // Worker cold_blob_split path: newer T2=3000 overwrites stale T1=1000
            insSess.run("sess-worker-newer", 3000, JSON.stringify({ title: "w-newer", ingestClean: { ids: ["fresh-t2"] } }));
            insCold.run("sess-worker-newer", "ingestClean", JSON.stringify({ ids: ["stale-t1"] }), 1000);
        } finally {
            db.close();
        }

        const wRes = await runSqliteMaintenanceInWorker(dbPath, {
            tasks: ["cold_blob_split"],
            stepYieldMs: 0,
        });
        assert.equal(wRes.ok, true, `worker cold_blob_split failed: ${JSON.stringify(wRes)}`);

        const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const wRow = verifyDb.prepare("SELECT value_json, updated_at FROM session_cold_blobs WHERE session_id = 'sess-worker-newer' AND blob_key = 'ingestClean'").get() as { value_json: string; updated_at: number };
            assert.deepEqual(JSON.parse(wRow.value_json), { ids: ["fresh-t2"] });
            assert.equal(wRow.updated_at, 3000);
        } finally {
            verifyDb.close();
        }
    } finally {
        await drainSqliteMaintenanceWorkers({ dbPath, abort: true, timeoutMs: 2_000 });
        rmBestEffort(dir);
    }
});

test("SW-9: sessionStorageStats includes session_cold_blobs bytes & row count and stays safe on legacy DBs without the table", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-sw9-stats-"));
    const dbPath = path.join(dir, "index.db");
    const legacyDbPath = path.join(dir, "legacy.db");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = path.join(dir, "no-config.json");
    const store = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
    try {
        const bulky = buildBulkyMetadata(256);
        store.ingestSession(planIngest(makeLegacySession("sess-stats-cold", bulky)));
        const stats = store.sessionStorageStats("sess-stats-cold");

        const raw = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const cold = raw.prepare(
                "SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(CAST(value_json AS BLOB))), 0) AS b FROM session_cold_blobs WHERE session_id = 'sess-stats-cold'",
            ).get() as { n: number; b: number };
            const hot = raw.prepare(
                "SELECT COALESCE(SUM(LENGTH(CAST(meta_json AS BLOB))), 0) + COALESCE(SUM(LENGTH(CAST(stats_json AS BLOB))), 0) " +
                    "+ COALESCE(SUM(LENGTH(CAST(metadata_json AS BLOB))), 0) + COALESCE(SUM(LENGTH(CAST(kstate_json AS BLOB))), 0) " +
                    "+ COALESCE(SUM(LENGTH(CAST(tail_json AS BLOB))), 0) + COALESCE(SUM(LENGTH(CAST(ccr_json AS BLOB))), 0) " +
                    "+ COALESCE(SUM(LENGTH(CAST(orphans_json AS BLOB))), 0) AS b FROM sessions WHERE session_id = 'sess-stats-cold'",
            ).get() as { b: number };
            assert.ok(cold.n >= COLD_METADATA_TOP_KEYS.length, `expected cold blob rows >= ${COLD_METADATA_TOP_KEYS.length}, got ${cold.n}`);
            assert.ok(cold.b > 20_000, `expected bulky cold blob bytes, got ${cold.b}`);
            assert.equal(stats.inlineBytes, hot.b + cold.b, "inlineBytes must include session_cold_blobs UTF-8 byte lengths");
            assert.equal(stats.rows.sessionExt, cold.n, "rows.sessionExt must account for session_cold_blobs rows");
        } finally {
            raw.close();
        }

        // Legacy read-only DB without session_cold_blobs table must not throw
        const seed = openSqliteDatabase(legacyDbPath, "node:sqlite").db;
        try {
            migrateSchema(seed);
            seed.exec("DROP TABLE session_cold_blobs");
            seed.prepare(
                `INSERT INTO sessions (session_id, status, created_at, updated_at, next_block_id, next_run_id,
                    meta_json, stats_json, metadata_json, kstate_json, tail_json)
                 VALUES ('legacy-only', 'active', 1000, 2000, 1, 1, '{}', '{}', '{"title":"ok"}', '{}', '{}')`,
            ).run();
        } finally {
            seed.close();
        }
        const roStore = UnifiedStore.open(legacyDbPath, undefined, { readOnly: true });
        try {
            const legacyStats = roStore.sessionStorageStats("legacy-only");
            assert.equal(legacyStats.rows.sessions, 1);
            assert.equal(legacyStats.rows.sessionExt, 0);
            assert.ok(legacyStats.inlineBytes > 0);
        } finally {
            roStore.close();
        }
    } finally {
        store.close();
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        rmBestEffort(dir);
    }
});
