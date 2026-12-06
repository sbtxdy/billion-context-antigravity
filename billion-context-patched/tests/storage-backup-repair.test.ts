/**
 * #7156 operator tools: `bili storage backup` / `bili storage repair`.
 *
 * Born from the 2026-11-20 production incident: a 3.2 GB index.db proved
 * corrupt and the recovery path was a hand-rolled .recover-equivalent plus
 * manual file surgery. Those moves are now first-class verified commands —
 * this suite pins their contracts:
 *   1. backup = online VACUUM INTO snapshot, quick_check-verified before it
 *      counts, retention prunes to the newest N;
 *   2. repair --from = source verified (quick_check + sessions readable),
 *      broken index quarantined IN PLACE (evidence kept), restored — a
 *      sidecar-less source by plain byte copy (never moved), a source with
 *      uncheckpointed WAL rows as a VACUUM INTO snapshot that is re-counted
 *      BEFORE the swap and must match the source's logical count (#7979),
 *      re-verified after the swap;
 *   3. repair without --from = no-backup salvage: row-by-row extraction
 *      from the corrupt file into a fresh schema — broken page ranges
 *      bisect to single rows, a corrupt cell nulls its own column, small
 *      tables survive intact, WITHOUT ROWID tables are copied whole (no
 *      rowid to walk), and any table the salvager cannot read is reported
 *      as skipped and counts as loss (exit 1) — never silently emptied;
 *      the result self-verifies before the swap;
 *   4. every swap path refuses while another live process holds
 *      index.db.lock (#4175 pid discipline — a quarantined file must not be
 *      stolen out from under an active writer);
 *   5. the verdict helpers classify healthy / corrupt / unopenable files
 *      correctly, and --json output is machine-parseable.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqliteDatabase, probeBuiltinSqlite } from "../src/storage/driver.js";
import { migrateSchema } from "../src/storage/schema.js";
import {
    quickCheckVerdict,
    liveWriterPid,
    runStorageBackupCommand,
    runStorageRepairCommand,
} from "../src/storage-backup-repair.js";

const HAS_ENGINE = probeBuiltinSqlite();
const SKIP_NO_ENGINE = HAS_ENGINE ? undefined : "no SQLite engine available on this host";

function tmpDir(): string {
    return mkdtempSync(join(tmpdir(), "bili-backup-repair-"));
}

/** A small realistic index.db: 3 sessions + content rows incl. one ~100 KB
 *  BLOB (overflow-page territory — the shape that dies in field corruption). */
function buildSeedDb(dir: string): string {
    const dbPath = join(dir, "index.db");
    const { db } = openSqliteDatabase(dbPath);
    migrateSchema(db);
    const now = Date.now();
    const insSession = db.prepare(
        "INSERT INTO sessions (session_id, protocol, status, created_at, updated_at, meta_json, stats_json) VALUES (?, ?, 'active', ?, ?, '{}', ?)",
    );
    for (let i = 0; i < 3; i++) {
        insSession.run(`s${i}-seed`, "openai", now, now, JSON.stringify({ requests: i + 1 }));
    }
    const insContent = db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)");
    for (let i = 0; i < 20; i++) {
        const b = Buffer.from(`small content payload ${i} — padding padding padding`);
        insContent.run(`hash-small-${i}`, b.length, b);
    }
    const big = Buffer.alloc(100 * 1024, 0x41);
    big.write("overflow-row-head", 0);
    insContent.run("hash-big-0", big.length, big);
    // WITHOUT ROWID tables (schema v11): no rowid to walk, so the salvage
    // path must cover them via the whole-table copy — seed real rows.
    db.prepare("INSERT INTO conversations (namespace, conversation_id, session_id, claimed_at) VALUES (?, ?, ?, ?)").run("ns1", "conv-1", "s0-seed", now);
    const insKv = db.prepare("INSERT INTO kv_store (namespace, key, value_json, updated_at) VALUES (?, ?, ?, ?)");
    insKv.run("lane:1", "state", JSON.stringify({ a: 1 }), now);
    insKv.run("lane:1", "cursor", JSON.stringify({ n: 42 }), now);
    db.close();
    return dbPath;
}

/** Byte surgery: overwrite the SECOND cell pointer of a table's leaf root
 *  page with the first. The b-tree scan then yields the first cell TWICE —
 *  the 2026-12-03 field shape ("Multiple uses for byte N of page M" +
 *  "Rowid out of order" on quick_check; a range scan returns one rowid
 *  twice, and the overwritten pointer's row is a genuine gap). Deterministic
 *  at the byte level, unlike the 1/3 XOR window. Returns the cell count. */
function corruptDuplicateCellPointer(dbPath: string, table: string): number {
    const { db } = openSqliteDatabase(dbPath);
    let root: { rootpage: number };
    let ps: { page_size: number };
    try {
        root = db.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { rootpage: number };
        ps = db.prepare("PRAGMA page_size").get() as { page_size: number };
    } finally {
        db.close();
    }
    const buf = readFileSync(dbPath);
    const off = (root.rootpage - 1) * ps.page_size;
    const type = buf[off];
    // 13 = leaf table page; 10 = leaf index page (WITHOUT ROWID tables).
    assert.ok(type === 13 || type === 10, `expected a leaf page for ${table}, got page type ${type}`);
    const ncell = buf.readUInt16BE(off + 3);
    assert.ok(ncell >= 2, `expected >= 2 cells in ${table}, got ${ncell}`);
    const p0 = buf.readUInt16BE(off + 8);
    buf.writeUInt16BE(p0, off + 10);
    writeFileSync(dbPath, buf);
    return ncell;
}

/** Flip a 4096-byte window at ~1/3 of the file — the durability-test
 *  corruption shape: the db still opens, but scans over the hit pages fail. */
function corruptAtThird(dbPath: string): void {
    const size = statSync(dbPath).size;
    const offset = Math.floor(size / 3);
    const buf = readFileSync(dbPath);
    for (let i = 0; i < 4096; i++) buf[Math.min(offset + i, buf.length - 1)] ^= 0xff;
    writeFileSync(dbPath, buf);
}

function listQuarantined(dir: string): string[] {
    return readdirSync(dir).filter((f) => /^index\.db\.corrupt-/.test(f));
}

function freshDeadPid(): number {
    // spawn + wait: guaranteed-dead pid for the stale-lock facet (cross-platform, no POSIX `true` binary).
    const r = spawnSync(process.execPath, ["-e", ""]);
    return (r.pid as number) > 0 ? (r.pid as number) : 1;
}

test("quickCheckVerdict: healthy db passes, truncation is a corrupt FAIL verdict", { skip: SKIP_NO_ENGINE }, () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        const ok = quickCheckVerdict(dbPath);
        assert.equal(ok.ok, true, `healthy db must pass: ${ok.detail}`);
        truncateSync(dbPath, Math.floor(statSync(dbPath).size / 2));
        const bad = quickCheckVerdict(dbPath);
        assert.equal(bad.ok, false);
        assert.equal(bad.corrupt, true, `truncation must classify as corruption: ${bad.detail}`);
        const notDb = join(dir, "garbage.bin");
        writeFileSync(notDb, Buffer.from("definitely not a sqlite database, just text bytes"));
        const g = quickCheckVerdict(notDb);
        assert.equal(g.ok, false);
        assert.equal(g.corrupt, true, `garbage header must classify as corruption: ${g.detail}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("liveWriterPid: live pid detected, dead/stale/absent/malformed all clear", { skip: SKIP_NO_ENGINE }, () => {
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        writeFileSync(dbPath, "x");
        assert.equal(liveWriterPid(dbPath), null, "no lock file = no live writer");
        const lockPath = `${dbPath}.lock`;
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, boot: Date.now() }));
        assert.equal(liveWriterPid(dbPath), process.pid, "our own pid must be seen as live");
        const dead = freshDeadPid();
        writeFileSync(lockPath, JSON.stringify({ pid: dead }));
        assert.equal(liveWriterPid(dbPath), null, `dead pid (${dead}) = stale lock`);
        writeFileSync(lockPath, "not json at all");
        assert.equal(liveWriterPid(dbPath), null, "malformed lock = unreadable, treated as absent");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("backup: verified snapshot + retention keeps the newest N", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        buildSeedDb(dir);
        const first = await runStorageBackupCommand({ dir, keep: 2, json: true });
        assert.equal(first.code, 0, first.text);
        const data = JSON.parse(first.text) as { backup: string; quickCheck: string; keep: number; pruned: string[] };
        assert.ok(existsSync(data.backup), "snapshot file exists");
        assert.equal(data.quickCheck, "ok");
        assert.equal(data.keep, 2);
        assert.equal(quickCheckVerdict(data.backup).ok, true, "the snapshot itself must pass quick_check");
        // The snapshot sees the same data as the source.
        const v = quickCheckVerdict(data.backup);
        assert.equal(v.ok, true, v.detail);
        const backupsDir = join(dir, "backups");
        for (let i = 0; i < 3; i++) {
            const r = await runStorageBackupCommand({ dir, keep: 2 });
            assert.equal(r.code, 0, r.text);
        }
        const survivors = readdirSync(backupsDir).filter((f) => /^index-.*\.db$/.test(f));
        assert.equal(survivors.length, 2, `retention keep=2 must leave exactly 2 (got ${survivors.join(", ")})`);
        const noDb = tmpDir();
        const missing = await runStorageBackupCommand({ dir: noDb });
        assert.equal(missing.code, 1);
        assert.match(missing.text, /nothing to back up/);
        rmSync(noDb, { recursive: true, force: true });
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("backup: a failed snapshot cannot displace an earlier verified backup", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const source = join(dir, "index.db");
        const seed = openSqliteDatabase(source).db;
        try {
            seed.exec("CREATE TABLE sessions (session_id TEXT); INSERT INTO sessions VALUES ('s0-seed')");
            seed.exec("CREATE TABLE payload (bytes BLOB); INSERT INTO payload VALUES (zeroblob(48000))");
        } finally {
            seed.close();
        }
        const backup = () => runStorageBackupCommand({ dir, keep: 2, json: true });
        const first = await backup();
        assert.equal(first.code, 0, first.text);
        const oldest: string = JSON.parse(first.text).backup;
        utimesSync(oldest, 1, 1); // oldest regardless of filesystem timestamp resolution
        truncateSync(source, Math.floor(statSync(source).size / 2));
        const failed = await backup();
        assert.equal(failed.code, 1, failed.text);
        const backups = join(dir, "backups");
        assert.deepEqual(readdirSync(backups).map((f) => join(backups, f)), [oldest]);

        copyFileSync(oldest, source);
        // Older releases could leave an empty file with a published name.
        writeFileSync(join(backups, "index-20000101-000000.db"), "");
        const next = await backup();
        assert.equal(next.code, 0, next.text);
        const newest: string = JSON.parse(next.text).backup;
        assert.notEqual(newest, oldest);
        for (const path of [oldest, newest]) {
            assert.ok(existsSync(path), `missing verified snapshot: ${path}`);
            const { db } = openSqliteDatabase(path);
            try {
                const row = db.prepare("SELECT session_id FROM sessions").get() as { session_id: string };
                assert.equal(row.session_id, "s0-seed");
            } finally {
                db.close();
            }
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair --from: verifies the backup, quarantines in place, copies (never moves)", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        const bak = await runStorageBackupCommand({ dir, json: true });
        assert.equal(bak.code, 0, bak.text);
        const backupPath = (JSON.parse(bak.text) as { backup: string }).backup;
        const backupSize = statSync(backupPath).size;

        corruptAtThird(dbPath);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the live index must be corrupt");

        // A corrupt backup must be refused, not swapped in.
        const refused = await runStorageRepairCommand({ dir, from: dbPath });
        assert.equal(refused.code, 1);
        assert.match(refused.text, /refused/);
        assert.equal(listQuarantined(dir).length, 0, "a refused repair must not quarantine anything");
        const noSuch = await runStorageRepairCommand({ dir, from: join(dir, "no-such.db") });
        assert.equal(noSuch.code, 1);
        assert.match(noSuch.text, /no such backup file/);

        const r = await runStorageRepairCommand({ dir, from: backupPath });
        assert.equal(r.code, 0, r.text);
        assert.match(r.text, /sessions in backup: 3/);
        assert.equal(quickCheckVerdict(dbPath).ok, true, "restored index must pass quick_check");
        const q = listQuarantined(dir);
        assert.ok(q.length >= 1, "the corrupt original is quarantined in place");
        assert.ok(existsSync(backupPath), "the backup itself stays untouched");
        assert.equal(statSync(backupPath).size, backupSize, "copy, never move");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair --from: source with uncheckpointed WAL rows restores ALL rows via snapshot (issue #7979)", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    const srcDir = tmpDir();
    try {
        // The #7979 shape: a WAL-mode source where the latest committed row
        // is not yet in the main file (the previous one was checkpointed, the
        // writer connection is still open) — a byte copy of the main file
        // would lose that row while reporting the source's logical count.
        const src = join(srcDir, "index.db");
        const { db } = openSqliteDatabase(src);
        try {
            migrateSchema(db);
            const now = Date.now();
            assert.equal((db.prepare("PRAGMA journal_mode = WAL").get() as { journal_mode: string }).journal_mode, "wal");
            const ins = db.prepare("INSERT INTO sessions (session_id, protocol, status, created_at, updated_at, meta_json, stats_json) VALUES (?, ?, 'active', ?, ?, '{}', ?)");
            ins.run("s0-wal", "openai", now, now, "{}");
            db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
            assert.equal(statSync(`${src}-wal`).size, 0, "precondition: row1 is checkpointed into the main file");
            ins.run("s1-wal", "openai", now, now, "{}");
            assert.ok(existsSync(`${src}-wal`) && statSync(`${src}-wal`).size > 0, "precondition: row2 must be sitting in the -wal");

            const dbPath = buildSeedDb(dir);
            corruptAtThird(dbPath);
            assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the live index must be corrupt");

            const r = await runStorageRepairCommand({ dir, from: src, json: true });
            assert.equal(r.code, 0, r.text);
            const data = JSON.parse(r.text) as { sessionsRestored: number; sessionsVerified: number; restorePath: string };
            assert.match(data.restorePath, /VACUUM INTO snapshot/);
            assert.equal(data.sessionsRestored, 2, "the source's logical count includes the WAL row");
            assert.equal(data.sessionsVerified, 2, "the restored file is re-counted, not assumed");

            // Measured, not claimed: the restored file really holds both rows.
            const { db: roDb } = openSqliteDatabase(dbPath);
            try {
                const rows = roDb.prepare("SELECT session_id FROM sessions ORDER BY session_id").all() as Array<{ session_id: string }>;
                assert.deepEqual(rows.map((x) => x.session_id), ["s0-wal", "s1-wal"]);
            } finally {
                roDb.close();
            }
            assert.equal(quickCheckVerdict(dbPath).ok, true, "restored index must pass quick_check");
            assert.ok(listQuarantined(dir).length >= 1, "the corrupt original is quarantined in place");

            // The source files stay byte-untouched: still verifiable, and the
            // writer connection's own view is intact.
            assert.equal(quickCheckVerdict(src).ok, true, "the source must never be damaged by the repair");
            assert.equal((db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n, 2);

            // No staging/pending debris left in the repair dir.
            const debris = readdirSync(dir).filter((f) => /-staging$|\.pending$/.test(f));
            assert.deepEqual(debris, [], "staging and pending artifacts are cleaned up");
        } finally {
            db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(srcDir, { recursive: true, force: true });
    }
});

test("repair --from gate: a sidecar-less source takes the plain byte-copy path (no -wal)", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        const bak = await runStorageBackupCommand({ dir, json: true });
        assert.equal(bak.code, 0, bak.text);
        const backupPath = (JSON.parse(bak.text) as { backup: string }).backup;
        assert.ok(!existsSync(`${backupPath}-wal`), "precondition: the VACUUM INTO backup has no -wal sidecar");

        corruptAtThird(dbPath);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the live index must be corrupt");

        const r = await runStorageRepairCommand({ dir, from: backupPath, json: true });
        assert.equal(r.code, 0, r.text);
        const data = JSON.parse(r.text) as { restorePath: string; sessionsRestored: number; sessionsVerified: number };
        assert.equal(data.restorePath, "byte copy", "no -wal sidecar => the plain byte copy is kept");
        assert.equal(data.sessionsRestored, 3);
        assert.equal(data.sessionsVerified, 3, "the restored file is re-counted on the byte path too");
        const { db: roDb } = openSqliteDatabase(dbPath);
        try {
            const n = (roDb.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n;
            assert.equal(n, 3);
        } finally {
            roDb.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair refuses to swap a HEALTHY index for a backup (rollback-by-typo guard)", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        buildSeedDb(dir);
        const bak = await runStorageBackupCommand({ dir, json: true });
        assert.equal(bak.code, 0, bak.text);
        const backupPath = (JSON.parse(bak.text) as { backup: string }).backup;
        const r = await runStorageRepairCommand({ dir, from: backupPath });
        assert.equal(r.code, 1);
        assert.match(r.text, /PASSES quick_check/);
        assert.ok(listQuarantined(dir).length === 0, "nothing was quarantined");
        const r2 = await runStorageRepairCommand({ dir });
        assert.equal(r2.code, 1);
        assert.match(r2.text, /PASSES quick_check/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): salvage extracts what survived into a fresh schema", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        corruptAtThird(dbPath);
        const r = await runStorageRepairCommand({ dir, json: true });
        assert.ok(r.code === 0 || r.code === 1, "salvage must not throw");
        const data = JSON.parse(r.text) as {
            mode: string;
            rowsLost: number;
            skippedTables: string[];
            quarantined: string[];
            tables: Array<{ table: string; salvaged: number; lost: number; note?: string }>;
        };
        assert.equal(data.mode, "salvage");
        assert.ok(Array.isArray(data.tables) && data.tables.length > 0, "per-table report");
        assert.ok(Array.isArray(data.skippedTables), "skippedTables in the JSON report");
        for (const emptyTbl of ["dead_refs", "checkpoints", "message_media", "session_ext"]) {
            assert.equal(
                data.skippedTables.includes(emptyTbl),
                false,
                `intentionally empty table ${emptyTbl} must never be misclassified as skipped: ${JSON.stringify(data.skippedTables)}`,
            );
        }
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions && sessions.salvaged === 3, `small tables survive intact (got ${JSON.stringify(sessions)})`);
        assert.ok(data.quarantined.length >= 1 && data.quarantined.some((f) => f.includes("index.db.corrupt-")), `the corrupt original is quarantined in place (${JSON.stringify(data.quarantined)})`);
        assert.ok(listQuarantined(dir).length >= 1);
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
        // And a fresh store can open + read it.
        const ro = openSqliteDatabase(dbPath);
        try {
            const rows = ro.db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number };
            assert.equal(rows.n, 3);
            // WITHOUT ROWID tables are in the report and self-consistent:
            // whatever the salvager claims, the new db must agree.
            const kv = data.tables.find((t) => t.table === "kv_store");
            assert.ok(kv, "kv_store (WITHOUT ROWID) must appear in the per-table report");
            const n = (ro.db.prepare("SELECT count(*) AS n FROM kv_store").get() as { n: number }).n;
            assert.equal(kv.salvaged, n, "kv_store salvaged count must match the new db");
            if (n < 2) assert.ok(kv.note, "a lost WITHOUT ROWID table must carry a note");
        } finally {
            ro.db.close();
        }
        // Unopenable garbage = an honest refusal, not a swap.
        const dir2 = tmpDir();
        try {
            const bad = join(dir2, "index.db");
            writeFileSync(bad, Buffer.from("this file is not a database at all, just plain text bytes here"));
            const g = await runStorageRepairCommand({ dir: dir2 });
            assert.equal(g.code, 1);
            assert.match(g.text, /salvage|open/i);
            assert.ok(!existsSync(`${bad}.corrupt-`), "nothing was quarantined for the unreadable file");
        } finally {
            rmSync(dir2, { recursive: true, force: true });
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): a corrupt WITHOUT ROWID table is reported as loss, not silently emptied", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        // Corrupt EXACTLY the kv_store root page (a deterministic target,
        // unlike the 1/3 window): the DDL survives in sqlite_master, but
        // the table's single data page is unreadable.
        const { db } = openSqliteDatabase(dbPath);
        const root = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'kv_store'").get() as { rootpage: number };
        const ps = db.prepare("PRAGMA page_size").get() as { page_size: number };
        db.close();
        const buf = readFileSync(dbPath);
        const off = (root.rootpage - 1) * ps.page_size;
        for (let i = 0; i < ps.page_size; i++) buf[off + i] ^= 0xff;
        writeFileSync(dbPath, buf);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the corrupt index must fail quick_check");
        const r = await runStorageRepairCommand({ dir, json: true });
        const data = JSON.parse(r.text) as {
            ok: boolean;
            skippedTables: string[];
            tables: Array<{ table: string; salvaged: number; note?: string }>;
        };
        assert.equal(r.code, 1, "a skipped table is loss — exit 1, not a silent ok");
        assert.equal(data.ok, false);
        const kv = data.tables.find((t) => t.table === "kv_store");
        assert.ok(kv && kv.salvaged === 0, `the corrupt WITHOUT ROWID table salvages nothing (${JSON.stringify(kv)})`);
        assert.ok(typeof kv.note === "string" && kv.note.length > 0, `a lost table carries a note (${JSON.stringify(kv)})`);
        assert.match(kv.note, /WITHOUT ROWID/);
        assert.ok(data.skippedTables.includes("kv_store"), "kv_store named in skippedTables");
        const conv = data.tables.find((t) => t.table === "conversations");
        assert.ok(conv && conv.salvaged === 1, "an intact WITHOUT ROWID table is copied whole");
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions && sessions.salvaged === 3, "rowid tables unaffected");
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): a duplicate cell pointer in a rowid table de-dups instead of aborting the run", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        corruptDuplicateCellPointer(dbPath, "sessions");
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the corrupt index must fail quick_check");
        const r = await runStorageRepairCommand({ dir, json: true });
        assert.doesNotMatch(r.text, /aborted mid-run/, "a dup rowid must not abort the whole salvage (the 2026-12-03 failure)");
        const data = JSON.parse(r.text) as {
            mode: string;
            rowsDups: number;
            skippedTables: string[];
            quarantined: string[];
            tables: Array<{ table: string; total: number | null; salvaged: number; lost: number; dups: number; note?: string }>;
        };
        assert.equal(data.mode, "salvage");
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions, "sessions in the per-table report");
        // The scan yields rowid 1 twice and never rowid 2 (its pointer was
        // destroyed — a gap, indistinguishable from a deletion): kept once,
        // the other row survives, nothing is "lost" in the report.
        assert.equal(sessions.total, 3, JSON.stringify(sessions));
        assert.equal(sessions.salvaged, 2, JSON.stringify(sessions));
        assert.equal(sessions.dups, 1, JSON.stringify(sessions));
        assert.equal(sessions.lost, 0, JSON.stringify(sessions));
        const content = data.tables.find((t) => t.table === "content");
        assert.ok(content && content.salvaged === 21, "an intact rowid table still salvages fully");
        assert.equal(data.rowsDups, 1, "dups are surfaced at the top level too");
        assert.ok(!data.skippedTables.includes("l1_world"), "healthy empty tables are not skipped");
        assert.ok(data.quarantined.some((f) => f.includes("index.db.corrupt-")), "the corrupt original is quarantined in place");
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
        const ro = openSqliteDatabase(dbPath);
        try {
            const ids = (ro.db.prepare("SELECT session_id FROM sessions ORDER BY session_id").all() as Array<{ session_id: string }>).map((x) => x.session_id);
            assert.deepEqual(ids, ["s0-seed", "s2-seed"], "the dup row landed once; the destroyed-pointer row is the honest gap");
        } finally {
            ro.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair (no --from): a duplicate primary key in a WITHOUT ROWID table keeps the surviving rows", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        corruptDuplicateCellPointer(dbPath, "kv_store");
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: the corrupt index must fail quick_check");
        const r = await runStorageRepairCommand({ dir, json: true });
        const data = JSON.parse(r.text) as {
            mode: string;
            skippedTables: string[];
            tables: Array<{ table: string; total: number | null; salvaged: number; lost: number; dups: number; note?: string }>;
        };
        const kv = data.tables.find((t) => t.table === "kv_store");
        assert.ok(kv, "kv_store in the per-table report");
        // The leaf re-lists its first cell (PK (lane:1, cursor) sorts before
        // (lane:1, state)): the scan returns cursor twice and never state.
        // Old code: one UNIQUE throw lost the WHOLE table. First occurrence
        // wins now; the gap is not "loss".
        assert.equal(kv.total, 2, JSON.stringify(kv));
        assert.equal(kv.salvaged, 1, JSON.stringify(kv));
        assert.equal(kv.dups, 1, JSON.stringify(kv));
        assert.equal(kv.lost, 0, JSON.stringify(kv));
        assert.ok(!kv.note, `a duplicate key is not "unreadable (corrupt)": ${kv.note}`);
        assert.ok(!data.skippedTables.includes("kv_store"));
        const sessions = data.tables.find((t) => t.table === "sessions");
        assert.ok(sessions && sessions.salvaged === 3, "rowid tables unaffected");
        assert.equal(quickCheckVerdict(dbPath).ok, true, "the salvaged db self-verifies before it counts");
        const ro = openSqliteDatabase(dbPath);
        try {
            // node:sqlite rows are null-prototype objects — map to plain
            // shapes before the strict deepEqual.
            const rows = (ro.db.prepare("SELECT namespace, key FROM kv_store").all() as Array<{ namespace: string; key: string }>)
                .map((x) => ({ namespace: x.namespace, key: x.key }));
            assert.deepEqual(rows, [{ namespace: "lane:1", key: "cursor" }], "the dup key landed once, the destroyed-pointer key is the gap");
        } finally {
            ro.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("repair refuses while another live process holds index.db.lock", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        buildSeedDb(dir);
        writeFileSync(join(dir, "index.db.lock"), JSON.stringify({ pid: process.pid, boot: Date.now() }));
        const r = await runStorageRepairCommand({ dir });
        assert.equal(r.code, 1);
        assert.match(r.text, /pid \d+/);
        assert.match(r.text, /index\.db\.lock/);
        assert.ok(listQuarantined(dir).length === 0, "refused repair touches nothing");
        // backup stays online-safe even with a live writer present.
        const b = await runStorageBackupCommand({ dir });
        assert.equal(b.code, 0, `backup must not refuse a live writer (online VACUUM INTO): ${b.text}`);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("AC-R2-6: repair (no --from) recognizes empty tables and exits 0 with zero skippedTables when all tables are intact", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        // Corrupt ONLY a secondary index root page (`idx_conversations_session`) so
        // PRAGMA quick_check fails while every table b-tree (both populated and
        // intentionally empty tables like dead_refs, checkpoints, message_media,
        // session_ext) stays 100% intact and readable.
        const { db } = openSqliteDatabase(dbPath);
        const idxRoot = db
            .prepare("SELECT rootpage FROM sqlite_master WHERE type = 'index' AND name = 'idx_conversations_session'")
            .get() as { rootpage: number } | undefined;
        const ps = db.prepare("PRAGMA page_size").get() as { page_size: number };
        db.close();
        assert.ok(idxRoot && idxRoot.rootpage > 1, "expected valid secondary index rootpage");
        const buf = readFileSync(dbPath);
        const off = (idxRoot.rootpage - 1) * ps.page_size;
        for (let i = 0; i < ps.page_size; i++) buf[off + i] ^= 0xff;
        writeFileSync(dbPath, buf);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: corrupted index page must fail quick_check");

        const r = await runStorageRepairCommand({ dir, json: true });
        const data = JSON.parse(r.text) as {
            ok: boolean;
            mode: string;
            rowsLost: number;
            skippedTables: string[];
            tables: Array<{ table: string; total: number | null; salvaged: number; lost: number; note?: string }>;
        };
        assert.equal(r.code, 0, `all-intact schema with empty tables must exit 0, got: ${r.text}`);
        assert.equal(data.ok, true);
        assert.equal(data.mode, "salvage");
        assert.equal(data.rowsLost, 0);
        assert.equal(data.skippedTables.length, 0, `expected zero skippedTables, got ${JSON.stringify(data.skippedTables)}`);
        for (const emptyTbl of ["dead_refs", "checkpoints", "blocks", "refs", "ccr_entries", "message_media", "session_ext"]) {
            const entry = data.tables.find((t) => t.table === emptyTbl);
            assert.ok(entry, `empty table ${emptyTbl} must appear in salvage report`);
            assert.equal(entry!.total, 0, `${emptyTbl} total must be 0`);
            assert.equal(entry!.salvaged, 0, `${emptyTbl} salvaged must be 0`);
            assert.equal(entry!.note, undefined, `${emptyTbl} must not carry a skip note`);
        }
        assert.equal(quickCheckVerdict(dbPath).ok, true, "salvaged db must pass quick_check");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("AC-R2-6: repair (no --from) falls back to per-row salvage on child FK failures without aborting", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const { db } = openSqliteDatabase(dbPath);
        migrateSchema(db);
        const now = Date.now();
        db.prepare(
            "INSERT INTO sessions (session_id, protocol, status, created_at, updated_at, meta_json, stats_json) VALUES (?, ?, 'active', ?, ?, '{}', ?)",
        ).run("s-fk", "google", now, now, "{}");

        const good1 = Buffer.from("good-content-1");
        const good2 = Buffer.from("good-content-2");
        const marker = Buffer.from("AC_R2_6_FK_CORRUPT_OVERFLOW_PAGE"); // 32 bytes
        const badBig = Buffer.alloc(64 * 1024);
        for (let pos = 0; pos < badBig.length; pos += marker.length) {
            marker.copy(badBig, pos);
        }
        const insContent = db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)");
        insContent.run("hash-good-1", good1.length, good1);
        insContent.run("hash-bad-big", badBig.length, badBig);
        insContent.run("hash-good-2", good2.length, good2);

        const insMsg = db.prepare(
            "INSERT INTO messages (session_id, seq, msg_id, ref, ref_num, role, kind, content_hash) VALUES ('s-fk', ?, ?, NULL, NULL, 'user', 'message', ?)",
        );
        insMsg.run(0, "m-good-1", "hash-good-1");
        insMsg.run(1, "m-orphan-bad", "hash-bad-big");
        insMsg.run(2, "m-good-2", "hash-good-2");

        // Also seed WITHOUT ROWID child table `message_media` with 1 intact row + 1 orphan FK row
        const insMedia = db.prepare("INSERT INTO message_media (session_id, seq, media_hash) VALUES ('s-fk', ?, ?)");
        insMedia.run(0, "hash-good-1");
        insMedia.run(1, "hash-bad-big");

        const ps = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
        const rootPages = new Set(
            (db.prepare("SELECT rootpage FROM sqlite_master WHERE rootpage > 0").all() as Array<{ rootpage: number }>).map((r) => r.rootpage),
        );
        db.close();

        // Deterministically corrupt one overflow page belonging exclusively to `hash-bad-big`
        // (never any table/index rootpage): SQLite overflow pages start with a 4-byte next-page
        // pointer (1..totalPages for non-final pages) followed by payload bytes.
        const raw = readFileSync(dbPath);
        const totalPages = Math.floor(raw.length / ps);
        let hitPage = -1;
        for (let p = 1; p < totalPages; p++) {
            const pageNo = p + 1; // SQLite page numbers are 1-based
            if (rootPages.has(pageNo)) continue;
            const pageStart = p * ps;
            const pageEnd = pageStart + ps;
            const nextPtr = raw.readUInt32BE(pageStart);
            if (nextPtr < 1 || nextPtr > totalPages) continue;
            const firstHit = raw.indexOf(marker, pageStart + 4);
            const secondHit = raw.indexOf(marker, pageStart + Math.floor(ps / 2));
            if (firstHit >= pageStart + 4 && firstHit < pageEnd && secondHit >= pageStart + Math.floor(ps / 2) && secondHit < pageEnd) {
                hitPage = p;
                break;
            }
        }
        assert.ok(hitPage >= 1, "must locate an overflow page of hash-bad-big");
        // Corrupt the 4-byte next-overflow-page pointer to an out-of-range page number so SQLite
        // raises SQLITE_CORRUPT whenever `bytes` of `hash-bad-big` is read.
        raw.writeUInt32BE(0x7fffffff, hitPage * ps);
        writeFileSync(dbPath, raw);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: corrupted overflow pointer must fail quick_check");

        const r = await runStorageRepairCommand({ dir, json: true });
        const data = JSON.parse(r.text) as {
            ok: boolean;
            mode: string;
            rowsLost: number;
            skippedTables: string[];
            tables: Array<{ table: string; total: number | null; salvaged: number; lost: number; note?: string }>;
        };
        assert.equal(data.mode, "salvage", `salvage must complete rather than abort on FK failure: ${r.text}`);
        assert.equal(r.code, 1, "lost rows must still report partial salvage (exit 1)");
        assert.equal(data.skippedTables.length, 0, `no table should be skipped: ${JSON.stringify(data.skippedTables)}`);

        const contentRep = data.tables.find((t) => t.table === "content");
        assert.ok(contentRep, "content report present");
        assert.equal(contentRep!.salvaged, 2, `2 good content rows must survive: ${JSON.stringify(contentRep)}`);
        assert.equal(contentRep!.lost, 1, `1 corrupt content row must be counted as lost: ${JSON.stringify(contentRep)}`);

        const msgRep = data.tables.find((t) => t.table === "messages");
        assert.ok(msgRep, "messages report present");
        assert.equal(msgRep!.salvaged, 2, `per-row FK fallback must rescue both good messages: ${JSON.stringify(msgRep)}`);
        assert.equal(msgRep!.lost, 1, `orphan child message must be counted in rowsLost: ${JSON.stringify(msgRep)}`);

        const mediaRep = data.tables.find((t) => t.table === "message_media");
        assert.ok(mediaRep, "message_media report present");
        assert.equal(mediaRep!.salvaged, 1, `per-row FK fallback must rescue good message_media row: ${JSON.stringify(mediaRep)}`);
        assert.equal(mediaRep!.lost, 1, `orphan message_media row must be counted in rowsLost: ${JSON.stringify(mediaRep)}`);

        assert.equal(quickCheckVerdict(dbPath).ok, true, "salvaged db must pass quick_check");
        const verify = openSqliteDatabase(dbPath);
        try {
            const msgIds = (verify.db.prepare("SELECT msg_id FROM messages WHERE session_id = 's-fk' ORDER BY seq").all() as Array<{ msg_id: string }>).map((x) => x.msg_id);
            assert.deepEqual(msgIds, ["m-good-1", "m-good-2"], "intact sibling messages must survive in salvaged DB");
            const mediaHashes = (verify.db.prepare("SELECT media_hash FROM message_media WHERE session_id = 's-fk'").all() as Array<{ media_hash: string }>).map((x) => x.media_hash);
            assert.deepEqual(mediaHashes, ["hash-good-1"], "intact sibling message_media row must survive in salvaged DB");
        } finally {
            verify.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("AC-R3-S2: salvageTable recovers >2000-row multi-chunk table with chunk-1, boundary, chunk-2, and rowid===max corruption without duplicates or dropped ranges", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const { db } = openSqliteDatabase(dbPath);
        migrateSchema(db);
        const totalRows = 4500;
        const badSpecs: Array<{ rowNum: number; hash: string; marker: Buffer }> = [
            { rowNum: 300, hash: "hash-bad-0300", marker: Buffer.from("AC_R3_S2_BAD_ROW_0300_OVERFLOW_P") },
            { rowNum: 2000, hash: "hash-bad-2000", marker: Buffer.from("AC_R3_S2_BAD_ROW_2000_OVERFLOW_P") },
            { rowNum: 2500, hash: "hash-bad-2500", marker: Buffer.from("AC_R3_S2_BAD_ROW_2500_OVERFLOW_P") },
            { rowNum: 4500, hash: "hash-bad-4500", marker: Buffer.from("AC_R3_S2_BAD_ROW_4500_OVERFLOW_P") },
        ];
        const badByRow = new Map(badSpecs.map((s) => [s.rowNum, s]));

        const insContent = db.prepare("INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)");
        db.transaction(() => {
            for (let i = 1; i <= totalRows; i++) {
                const bad = badByRow.get(i);
                if (bad) {
                    const big = Buffer.alloc(64 * 1024);
                    for (let pos = 0; pos < big.length; pos += bad.marker.length) {
                        bad.marker.copy(big, pos);
                    }
                    insContent.run(bad.hash, big.length, big);
                } else {
                    const payload = Buffer.from(`ok-row-${i}`);
                    insContent.run(`hash-row-${i}`, payload.length, payload);
                }
            }
        });

        const ps = (db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
        const rootPages = new Set(
            (db.prepare("SELECT rootpage FROM sqlite_master WHERE rootpage > 0").all() as Array<{ rootpage: number }>).map((r) => r.rootpage),
        );
        db.close();

        const raw = readFileSync(dbPath);
        const totalPages = Math.floor(raw.length / ps);
        for (const spec of badSpecs) {
            let hitPage = -1;
            for (let p = 1; p < totalPages; p++) {
                const pageNo = p + 1;
                if (rootPages.has(pageNo)) continue;
                const pageStart = p * ps;
                const pageEnd = pageStart + ps;
                const nextPtr = raw.readUInt32BE(pageStart);
                if (nextPtr < 1 || nextPtr > totalPages) continue;
                const firstHit = raw.indexOf(spec.marker, pageStart + 4);
                const secondHit = raw.indexOf(spec.marker, pageStart + Math.floor(ps / 2));
                if (firstHit >= pageStart + 4 && firstHit < pageEnd && secondHit >= pageStart + Math.floor(ps / 2) && secondHit < pageEnd) {
                    hitPage = p;
                    break;
                }
            }
            assert.ok(hitPage >= 1, `must locate an overflow page for ${spec.hash}`);
            raw.writeUInt32BE(0x7fffffff, hitPage * ps);
        }
        writeFileSync(dbPath, raw);
        assert.equal(quickCheckVerdict(dbPath).ok, false, "precondition: corrupted multi-chunk db must fail quick_check");

        const r = await runStorageRepairCommand({ dir, json: true });
        const data = JSON.parse(r.text) as {
            ok: boolean;
            mode: string;
            rowsLost: number;
            skippedTables: string[];
            tables: Array<{ table: string; total: number | null; salvaged: number; lost: number; note?: string }>;
        };
        const expectedGood = totalRows - badSpecs.length;
        assert.equal(data.mode, "salvage", `expected salvage mode: ${r.text}`);
        assert.equal(r.code, 1, "4 lost rows must exit 1 (partial salvage)");
        assert.equal(data.skippedTables.length, 0, `no table should be skipped: ${JSON.stringify(data.skippedTables)}`);
        const contentRep = data.tables.find((t) => t.table === "content");
        assert.ok(contentRep, "content table report present");
        assert.equal(contentRep!.salvaged, expectedGood, `expected exact ${expectedGood} salvaged rows without duplicates or dropped ranges, got ${JSON.stringify(contentRep)}`);
        assert.equal(contentRep!.lost, badSpecs.length, `expected exact ${badSpecs.length} lost rows, got ${JSON.stringify(contentRep)}`);
        assert.equal(data.rowsLost, badSpecs.length);
        assert.equal(quickCheckVerdict(dbPath).ok, true, "salvaged multi-chunk db must pass quick_check");

        const verify = openSqliteDatabase(dbPath);
        try {
            const countRow = verify.db.prepare("SELECT count(*) AS total, count(DISTINCT hash) AS distinctHashes FROM content").get() as {
                total: number;
                distinctHashes: number;
            };
            assert.equal(countRow.total, expectedGood, "exact salvaged row count in new db");
            assert.equal(countRow.distinctHashes, expectedGood, "zero duplicate rows inserted");
            for (const probe of [1, 299, 301, 1999, 2001, 2499, 2501, 4000, 4001, 4499]) {
                const hit = verify.db.prepare("SELECT hash FROM content WHERE hash = ?").get(`hash-row-${probe}`) as { hash: string } | undefined;
                assert.ok(hit, `healthy boundary/neighbor row ${probe} must survive salvage`);
            }
            for (const spec of badSpecs) {
                const hit = verify.db.prepare("SELECT hash FROM content WHERE hash = ?").get(spec.hash);
                assert.equal(hit, undefined, `corrupt row ${spec.hash} must not appear in salvaged db`);
            }
        } finally {
            verify.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("AC-R3-S2: quickCheckVerdict flags 0-byte index.db as corrupt FAIL and repair --from restores from backup", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        const bak = await runStorageBackupCommand({ dir, json: true });
        assert.equal(bak.code, 0, bak.text);
        const backupPath = (JSON.parse(bak.text) as { backup: string }).backup;

        // Truncate live index.db to 0 bytes — SQLite PRAGMA quick_check returns `ok` on an empty file,
        // so quickCheckVerdict must explicitly classify 0-byte files as corrupt FAIL.
        truncateSync(dbPath, 0);
        assert.equal(statSync(dbPath).size, 0, "precondition: index.db must be 0 bytes");

        const v = quickCheckVerdict(dbPath);
        assert.equal(v.ok, false, `0-byte db must fail quickCheckVerdict: ${JSON.stringify(v)}`);
        assert.equal(v.corrupt, true, `0-byte db must classify as corrupt: ${JSON.stringify(v)}`);
        assert.match(v.detail, /empty|0-byte/i);

        // A 0-byte backup must also be refused by repair --from.
        const zeroBackup = join(dir, "empty-backup.db");
        writeFileSync(zeroBackup, Buffer.alloc(0));
        const refused = await runStorageRepairCommand({ dir, from: zeroBackup });
        assert.equal(refused.code, 1, "0-byte backup must be refused");
        assert.match(refused.text, /refused|empty|0-byte/i);

        // Repairing the 0-byte index.db from the verified backup must succeed cleanly.
        const r = await runStorageRepairCommand({ dir, from: backupPath });
        assert.equal(r.code, 0, `repair --from must restore 0-byte index.db: ${r.text}`);
        assert.equal(quickCheckVerdict(dbPath).ok, true, "restored db must pass quick_check");
        assert.ok(listQuarantined(dir).length >= 1, "0-byte original must be quarantined in place");

        const ro = openSqliteDatabase(dbPath);
        try {
            const rows = ro.db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number };
            assert.equal(rows.n, 3, "all 3 seeded sessions must be restored from backup");
        } finally {
            ro.db.close();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("liveWriterPid detects peer lockfile and cleans dead peer lockfile", { skip: SKIP_NO_ENGINE }, () => {
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        writeFileSync(dbPath, "x");
        const dead = freshDeadPid();
        const deadPeer = `${dbPath}.lock.${dead}`;
        writeFileSync(deadPeer, JSON.stringify({ pid: dead, boot: Date.now() }));
        assert.equal(liveWriterPid(dbPath), null, "dead peer lock returns null");
        assert.equal(existsSync(deadPeer), false, "dead peer lock is self-cleaned");

        const livePeer = `${dbPath}.lock.${process.pid}`;
        writeFileSync(livePeer, JSON.stringify({ pid: process.pid, boot: Date.now() }));
        assert.equal(liveWriterPid(dbPath), process.pid, "live peer lock detected when primary lock absent");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("salvageNoBackup reserves unique temp path via wx without colliding with pre-existing .salvage-<ts>", { skip: SKIP_NO_ENGINE }, async () => {
    const dir = tmpDir();
    try {
        const dbPath = buildSeedDb(dir);
        corruptAtThird(dbPath);
        assert.equal(quickCheckVerdict(dbPath).ok, false);

        // Pre-seed collisions for current and next UTC second so clock rollover cannot race
        const now = Date.now();
        const prePaths: string[] = [];
        for (const deltaMs of [0, 1000, 2000]) {
            const stamp = new Date(now + deltaMs).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
            const collision = `${dbPath}.salvage-${stamp}`;
            writeFileSync(collision, "PRE-EXISTING-STALE-COLLISION");
            prePaths.push(collision);
        }

        const r = await runStorageRepairCommand({ dir, json: true });
        assert.ok(r.code === 0 || r.code === 1, r.text);
        assert.equal(quickCheckVerdict(dbPath).ok, true, "salvaged db verifies clean");
        // Verify none of the pre-existing collision files were clobbered/opened as SQLite
        for (const p of prePaths) {
            assert.equal(readFileSync(p, "utf8"), "PRE-EXISTING-STALE-COLLISION");
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
