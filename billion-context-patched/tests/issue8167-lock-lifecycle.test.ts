// #8167: lockfile ownership, test-runner guard, and shared-topology close discipline.
import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";
import { StorageIntegrityError, UnifiedStore } from "../src/storage/store.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { liveWriterPid } from "../src/storage-backup-repair.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);

function seed8167(id: string): LegacySessionLike {
    const messages = Array.from({ length: 4 }, (_, i) => ({ id: `m${i}`, role: "user" as const, contentType: "text" as const, text: `original ${i}`, ts: 1000 + i }));
    const blocks: LegacySessionLike["state"]["blocks"] = messages.map((message, i) => ({
        blockId: `b${i}`, runId: "r1", tier: 1, summary: `summary ${i}`, directMessageIds: [message.id],
        effectiveMessageIds: [message.id], directBlockIds: [], compressedTokens: 1, createdAt: 1,
        survivedCount: 0, generation: "young", active: i % 2 === 0,
    }));
    return {
        id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {},
        state: { blocks, nextBlockId: 5, nextRunId: 2, messageRefs: { byRaw: {}, byRef: {} } },
        blockContents: new Map(blocks.map((block, i) => [block.blockId, {
            full: { text: `full ${i}`, count: 1 }, one: { text: `one ${i}`, count: 1 },
        }])), lastMessages: messages, lastMessagesFolded: false,
    };
}

const CHILD = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const { UnifiedStore } = await import("./src/storage/store.ts");
const dir = process.env.BILI_T8167_DIR;
const tag = process.env.BILI_T8167_TAG;
const store = UnifiedStore.open(join(dir, "index.db"));
writeFileSync(join(dir, \`ready-\${tag}\`), String(process.pid));
for (;;) {
    if (existsSync(join(dir, \`close-\${tag}\`))) {
        store.close();
        process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 50));
}
`;

function spawnChild(dir: string, tag: string): ChildProcess {
    return spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", CHILD], {
        cwd: ROOT,
        env: { ...process.env, BILI_T8167_DIR: dir, BILI_T8167_TAG: tag },
        stdio: ["ignore", "ignore", "ignore"],
    });
}

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < ms) {
        if (cond()) return;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
}

function exitOf(ch: ChildProcess): Promise<number> {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("child did not exit in time")), 40000);
        ch.on("exit", (code) => {
            clearTimeout(t);
            resolve(code ?? -1);
        });
        ch.on("error", (err) => {
            clearTimeout(t);
            reject(err);
        });
    });
}

function lockPid(lockPath: string): number {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
    assert.ok(typeof parsed.pid === "number", `lockfile ${lockPath} carries a numeric pid`);
    return parsed.pid as number;
}

test("#8167: lockfile lifetime is the first writer's — no overwrite on open, no foreign unlink on close", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-"));
    const lock = path.join(dir, "index.db.lock");
    const children: ChildProcess[] = [];
    t.after(() => {
        for (const ch of children) {
            try { ch.kill("SIGKILL"); } catch { /* already gone */ }
        }
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    });

    const ch1 = spawnChild(dir, "1");
    children.push(ch1);
    await waitFor(() => existsSync(path.join(dir, "ready-1")), 60000, "first writer to open the store");
    const pid1 = Number(readFileSync(path.join(dir, "ready-1"), "utf8"));
    assert.equal(lockPid(lock), pid1, "first writer stamps the lockfile");

    const ch2 = spawnChild(dir, "2");
    children.push(ch2);
    await waitFor(() => existsSync(path.join(dir, "ready-2")), 60000, "second writer to open the store");
    assert.equal(lockPid(lock), pid1, "second opener left the first writer's lock record in place (#8167)");

    writeFileSync(path.join(dir, "close-2"), "1");
    const code2 = await exitOf(ch2);
    assert.equal(code2, 0, "second writer exited cleanly");
    assert.ok(existsSync(lock), "later writer's close left the first writer's lockfile in place");
    assert.equal(lockPid(lock), pid1, "lockfile still records the first writer after the later writer exited");

    writeFileSync(path.join(dir, "close-1"), "1");
    const code1 = await exitOf(ch1);
    assert.equal(code1, 0, "first writer exited cleanly");
    assert.ok(!existsSync(lock), "first writer's close removed its own lock record");
});

test("#8167/#4175: a stale lock (dead pid) is still taken over by the next opener", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-stale-"));
    const lock = path.join(dir, "index.db.lock");
    let child: ChildProcess | undefined;
    t.after(() => {
        try { child?.kill("SIGKILL"); } catch { /* already gone */ }
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    });

    writeFileSync(lock, JSON.stringify({ pid: 999999999, boot: Date.now() }));
    child = spawnChild(dir, "1");
    await waitFor(() => existsSync(path.join(dir, "ready-1")), 60000, "opener to take over the stale lock");
    const pid1 = Number(readFileSync(path.join(dir, "ready-1"), "utf8"));
    assert.equal(lockPid(lock), pid1, "stale lock (dead pid) was taken over");
    writeFileSync(path.join(dir, "close-1"), "1");
    assert.equal(await exitOf(child), 0);
    assert.ok(!existsSync(lock), "own record removed on close");
});

test("#8167 point 5: test-runner guard truth table — ambient XDG never resolves to production under node --test", async () => {
    const { _defaultDirForTest } = await import("../src/persist.ts");
    const saved = {
        ntc: process.env.NODE_TEST_CONTEXT,
        argv1: process.argv[1],
        bsd: process.env.BILI_SESSIONS_DIR,
        xdgData: process.env.XDG_DATA_HOME,
        xdgConfig: process.env.XDG_CONFIG_HOME,
    };
    const fakeXdgData = mkdtempSync(path.join(os.tmpdir(), "bili-8167-xdg-"));
    const fakeXdgConfig = mkdtempSync(path.join(os.tmpdir(), "bili-8167-xdgcfg-"));
    try {
        process.env.XDG_CONFIG_HOME = fakeXdgConfig;
        delete process.env.BILI_SESSIONS_DIR;
        process.argv[1] = path.join(HERE, "issue8167-lock-lifecycle.test.ts");
        process.env.NODE_TEST_CONTEXT = "child-v8";

        delete process.env.XDG_DATA_HOME;
        let r = _defaultDirForTest();
        assert.equal(r.guard, true, "guard fires inside the test runner with no explicit channel and an ambient XDG root");
        assert.ok(
            r.dir.startsWith(os.tmpdir() + path.sep) && r.dir.includes("bili-test-store-"),
            `guard dir is a throwaway tmp root, got ${r.dir}`,
        );

        process.env.XDG_DATA_HOME = fakeXdgData;
        r = _defaultDirForTest();
        assert.equal(r.guard, false, "deliberate temp XDG placement is not the ambient vector");
        assert.equal(r.dir, path.join(fakeXdgData, "billion-context", "sessions"), "default resolves under the test's own XDG home");

        process.env.BILI_SESSIONS_DIR = path.join(fakeXdgData, "explicit");
        r = _defaultDirForTest();
        assert.equal(r.guard, false, "explicit BILI_SESSIONS_DIR disables the guard");
        assert.equal(r.dir, process.env.BILI_SESSIONS_DIR);
        delete process.env.BILI_SESSIONS_DIR;

        process.argv[1] = path.join(ROOT, "dist", "index.js");
        r = _defaultDirForTest();
        assert.equal(r.guard, false, "non-test entry (dist/index.js) does not trigger the guard");
        assert.equal(r.dir, path.join(fakeXdgData, "billion-context", "sessions"), "ambient XDG resolution unchanged when the guard is off");

        delete process.env.NODE_TEST_CONTEXT;
        process.argv[1] = path.join(HERE, "issue8167-lock-lifecycle.test.ts");
        r = _defaultDirForTest();
        assert.equal(r.guard, false, "no NODE_TEST_CONTEXT: guard off");
    } finally {
        process.env.NODE_TEST_CONTEXT = saved.ntc;
        process.argv[1] = saved.argv1;
        process.env.BILI_SESSIONS_DIR = saved.bsd;
        process.env.XDG_DATA_HOME = saved.xdgData;
        process.env.XDG_CONFIG_HOME = saved.xdgConfig;
        rmSync(fakeXdgData, { recursive: true, force: true });
        rmSync(fakeXdgConfig, { recursive: true, force: true });
    }
});

test("#8167: shared-topology close() is a hard exit — the WAL survives a local close", (t) => {
    const sharedDir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-shared-"));
    const savedBsd = process.env.BILI_SESSIONS_DIR;
    const savedForceShared = process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY;
    process.env.BILI_SESSIONS_DIR = sharedDir;
    process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY = "1";
    const dbPath = path.join(sharedDir, "index.db");
    const wal = dbPath + "-wal";
    t.after(() => {
        if (savedBsd === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = savedBsd;
        if (savedForceShared === undefined) delete process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY;
        else process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY = savedForceShared;
        try {
            rmSync(sharedDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch {
            /* pinned by the hard-exit handle until process exit */
        }
    });

    const store = UnifiedStore.open(dbPath);
    assert.equal(store.sharedTopology, true, "shared dir resolves as sharedTopology");
    store.ingestSession(planIngest(seed8167("wal-pin")));
    assert.ok(existsSync(wal), "committed write left WAL frames behind");
    store.close();
    assert.ok(existsSync(wal), "#8167: shared-topology close() skipped the kernel close (WAL retained, no unlink path)");

    const store2 = UnifiedStore.open(dbPath);
    const raw = openSqliteDatabase(dbPath, "node:sqlite", { readOnly: true }).db;
    const row = raw.prepare("SELECT count(*) AS n FROM blocks WHERE session_id = ?").get("wal-pin") as { n: number };
    assert.equal(row.n, 4, "WAL tail replayed on the next open");
    raw.close();
    store2.close();
});

test("#8167: a private-path store keeps the normal close — WAL reclaimed, handle released", (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-private-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const dbPath = path.join(dir, "index.db");
    const wal = dbPath + "-wal";

    const store = UnifiedStore.open(dbPath);
    assert.equal(store.sharedTopology, false, "private dir is not sharedTopology");
    store.ingestSession(planIngest(seed8167("private")));
    assert.ok(existsSync(wal), "committed write left WAL frames behind");
    store.close();
    assert.ok(!existsSync(wal), "#8167: private close runs the kernel last-connection close (WAL checkpointed + removed)");

    const raw = openSqliteDatabase(dbPath, "node:sqlite").db;
    const row = raw.prepare("SELECT count(*) AS n FROM blocks WHERE session_id = ?").get("private") as { n: number };
    assert.equal(row.n, 4, "rows checkpointed into the main file");
    raw.close();
});

test("P1-6 (#8167): first writer exiting first keeps later writer visible via peer lock", async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-8167-peer-"));
    const dbPath = path.join(dir, "index.db");
    const primaryLock = path.join(dir, "index.db.lock");
    const children: ChildProcess[] = [];
    t.after(() => {
        for (const ch of children) {
            try { ch.kill("SIGKILL"); } catch { /* already gone */ }
        }
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    });

    const ch1 = spawnChild(dir, "1");
    children.push(ch1);
    await waitFor(() => existsSync(path.join(dir, "ready-1")), 60000, "first writer");
    const pid1 = Number(readFileSync(path.join(dir, "ready-1"), "utf8"));
    assert.equal(lockPid(primaryLock), pid1);

    const ch2 = spawnChild(dir, "2");
    children.push(ch2);
    await waitFor(() => existsSync(path.join(dir, "ready-2")), 60000, "second writer");
    const pid2 = Number(readFileSync(path.join(dir, "ready-2"), "utf8"));
    const peerLock2 = `${primaryLock}.${pid2}`;
    assert.ok(existsSync(peerLock2), "second writer recorded its per-PID peer lockfile");
    assert.equal(lockPid(peerLock2), pid2);

    // First writer exits FIRST and unlinks primary lock
    writeFileSync(path.join(dir, "close-1"), "1");
    assert.equal(await exitOf(ch1), 0);
    assert.ok(!existsSync(primaryLock), "first writer removed primary lock");
    assert.ok(existsSync(peerLock2), "second writer's peer lock survived first writer's exit");

    // Both liveWriterPid and a third opener must still detect pid2!
    assert.equal(liveWriterPid(dbPath), pid2, "liveWriterPid still detects second writer via peer lock");
    const store3 = UnifiedStore.open(dbPath);
    assert.equal(store3.activeForeignWriter(), pid2, "third opener sees second writer as activeForeignWriter");
    store3.close();
    assert.ok(!existsSync(primaryLock), "third opener cleaned up its own primary lock on close");
    assert.ok(existsSync(peerLock2), "third opener left second writer's peer lock intact");

    // Finally stop second writer -> peer lock cleaned, zero locks left
    writeFileSync(path.join(dir, "close-2"), "1");
    assert.equal(await exitOf(ch2), 0);
    assert.ok(!existsSync(peerLock2), "second writer cleaned up its own peer lock on exit");
    assert.equal(liveWriterPid(dbPath), null);
});

test("P1-5: open() failure under sharedTopology releases handle so Windows rename/unlink succeeds", (t) => {
    const sharedDir = mkdtempSync(path.join(os.tmpdir(), "bili-p1-5-shared-"));
    const savedBsd = process.env.BILI_SESSIONS_DIR;
    const savedForceShared = process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY;
    process.env.BILI_SESSIONS_DIR = sharedDir;
    process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY = "1";
    const dbPath = path.join(sharedDir, "index.db");
    t.after(() => {
        if (savedBsd === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = savedBsd;
        if (savedForceShared === undefined) delete process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY;
        else process.env.BILI_TEST_FORCE_SHARED_TOPOLOGY = savedForceShared;
        rmSync(sharedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    writeFileSync(dbPath, "corrupt-sqlite-header-bytes-".repeat(20));
    assert.throws(
        () => UnifiedStore.open(dbPath),
        (err: unknown) => err instanceof StorageIntegrityError,
        "corrupt shared index.db throws StorageIntegrityError",
    );
    // On Windows, a leaked handle in sharedTopology would fail renameSync with EBUSY.
    const movedPath = `${dbPath}.moved`;
    renameSync(dbPath, movedPath);
    assert.ok(existsSync(movedPath), "handle was closed on open() failure so renameSync succeeded");
});

test("P1-7: cross-connection state_fields and same-cardinality refs updates invalidate caches via data_version", (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bili-p1-7-dv-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const dbPath = path.join(dir, "index.db");

    const storeA = UnifiedStore.open(dbPath);
    const storeB = UnifiedStore.open(dbPath);
    try {
        const makeSession = (tag: string, rawId: string): LegacySessionLike => {
            const base = seed8167("dv-sess");
            base.state.messageRefs = { byRaw: { [rawId]: "m00001" }, byRef: { m00001: rawId } };
            (base.state as unknown as Record<string, unknown>).lastNudgeShownTokens = tag === "A" ? 111 : 222;
            return base;
        };

        // 1. storeA ingests initial state (warms stateFieldCache + refsSyncMemo with count=1, maxOrd=0)
        const planA = planIngest(makeSession("A", "raw-A"));
        planA.stateFields = { customKey: JSON.stringify("val-A") };
        storeA.ingestSession(planA);
        assert.equal(storeA.getStateFields("dv-sess")?.customKey, JSON.stringify("val-A"));

        // 2. storeB (separate sqlite connection) overwrites customKey AND replaces raw-A with raw-B
        //    Notice refs keep exact same COUNT(*)=1 and MAX(ord)=0!
        const planB = planIngest(makeSession("B", "raw-B"));
        planB.stateFields = { customKey: JSON.stringify("val-B") };
        storeB.ingestSession(planB);

        // 3. storeA reads stateFields -> data_version mismatch clears stale cache and reads val-B
        assert.equal(storeA.getStateFields("dv-sess")?.customKey, JSON.stringify("val-B"));

        // 4. storeA re-ingests planA ("val-A" + "raw-A") -> data_version must invalidate
        //    stateFieldCache and refsSyncMemo so storeA actually writes "val-A" and "raw-A" back!
        storeA.ingestSession(planA);

        // Verify via storeB & raw SQLite that both state_fields and refs reflect storeA's write
        assert.equal(storeB.getStateFields("dv-sess")?.customKey, JSON.stringify("val-A"));
        const raw = openSqliteDatabase(dbPath, "node:sqlite", { readOnly: true }).db;
        try {
            const refRow = raw.prepare("SELECT raw_id FROM refs WHERE session_id = ?").get("dv-sess") as { raw_id: string };
            assert.equal(refRow.raw_id, "raw-A", "refsSyncMemo invalidated so raw-A overwrote same-cardinality raw-B");
        } finally {
            raw.close();
        }
    } finally {
        storeB.close();
        storeA.close();
    }
});
