import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { createInitialState } from "acp-kernel";
import { SessionStore, relPathFor } from "../src/persist.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import { restoreExportDirName } from "../src/image-restore.ts";
import { createSession } from "../src/session.ts";

const now = 1_800_000_000_000;
const day = 86_400_000;
const root = mkdtempSync(path.join(tmpdir(), "bili-gc-suffix-"));
const env = {
    BILI_CONFIG_FILE: path.join(root, "no-config.json"), BILI_STORAGE_UNIFIED: "legacy",
    BILI_PERSIST_ZSTD: "0", BILI_SESSION_GC: "1", BILI_SESSION_GC_MAX_AGE_DAYS: "7",
    BILI_SESSION_GC_MAX_TOKENS: "1000000",
};
const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
Object.assign(process.env, env);
after(() => {
    for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
});

async function fixture(run: (f: {
    write: (name: string, value: unknown, old?: boolean) => string;
    session: (name: string, old?: boolean) => string;
    companion: (name: string, value?: unknown, old?: boolean) => string;
    sweep: () => ReturnType<typeof gcSessionFiles>;
    store: SessionStore;
    dir: string;
}) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(root, "case-"));
    const store = new SessionStore({ dir });
    const write = (name: string, value: unknown, old = true) => {
        const full = path.join(dir, name);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, typeof value === "string" ? value : JSON.stringify(value));
        const time = new Date(old ? now - 10 * day : now);
        utimesSync(full, time, time);
        return full;
    };
    try {
        await run({ write, store, dir,
            session: (name, old = false) => write(name, {
                version: 1, id: name, savedAt: old ? now - 10 * day : now,
                state: { blocks: [] }, contextTokens: 12,
            }, old),
            companion: (name, value = { version: 1, byHash: { h: "original" }, byRef: {} }, old = true) => write(name, value, old),
            sweep: () => gcSessionFiles({
                dir,
                store,
                now,
                imgRoot: path.join(dir, "retrieve", "img"),
                textRoot: path.join(dir, "retrieve", "text"),
                legacyRetrieveRoot: path.join(dir, "retrieve"),
            }),
        });
    } finally {
        store.closeQuietly();
    }
}

for (const stem of ["abc", "a_b", "雪🧭"]) {
    test(`orphan checks preserve arbitrary suffix matches across namespaces: ${stem}`, async () => {
        await fixture(async ({ session, companion, sweep }) => {
            session(`openai/any-prefix${stem}.json`);
            const content = companion(`_unknown/${stem}.content-store.json`);
            const original = readFileSync(content);
            const result = await sweep();
            assert.equal(result.kept, 2);
            assert.equal(result.companionsRemoved, 0);
            assert.deepEqual(readFileSync(content), original);
        });
    });
}

test("similar nonmatching suffixes do not keep orphaned content", async () => {
    await fixture(async ({ session, companion, sweep }) => {
        const live = session("openai/host_abc-other.json");
        const orphan = companion("_unknown/abc.content-store.json");
        assert.equal((await sweep()).companionsRemoved, 1);
        assert.equal(existsSync(orphan), false);
        assert.equal(existsSync(live), true);
    });
});

for (const unreadable of ["{bad-json", { version: 7, byHash: {}, byRef: {} }]) {
    test(`co-deletion retains a live fallback when a twin's own store is unreadable: ${typeof unreadable}`, async () => {
        await fixture(async ({ session, companion, sweep }) => {
            const stale = session("_unknown/abc.json", true);
            const fallback = companion("_unknown/abc.content-store.json");
            const live = session("openai/host_abc.json");
            const own = companion("openai/host_abc.content-store.json", unreadable);
            const result = await sweep();
            assert.equal(result.removed, 1);
            assert.equal(result.companionsRemoved, 0);
            assert.equal(existsSync(stale), false);
            for (const file of [fallback, live, own]) assert.equal(existsSync(file), true);
        });
    });
}

test("deleted twins no longer reference either companion in the same sweep", async () => {
    await fixture(async ({ session, companion, sweep }) => {
        const files = [session("_unknown/abc.json", true), companion("_unknown/abc.content-store.json"),
            session("openai/host_abc.json", true), companion("openai/host_abc.content-store.json")];
        const result = await sweep();
        assert.equal(result.removed, 2);
        assert.equal(result.companionsRemoved, 2);
        for (const file of files) assert.equal(existsSync(file), false);
    });
});

test("co-deletion probes adopted twin stores in the original filesystem-walk order", async () => {
    await fixture(async ({ session, companion, sweep, store, dir }) => {
        session("_unknown/key.json", true);
        const fallback = companion("_unknown/key.content-store.json");
        session("a/zzkey.json");
        const a = companion("a/zzkey.content-store.json");
        session("z/aakey.json");
        const z = companion("z/aakey.content-store.json");
        const expected = readdirSync(dir).filter((name) => name === "a" || name === "z").map((name) => name === "a" ? a : z);
        const observed: string[] = [];
        const read = store.readRawFile.bind(store);
        store.readRawFile = async (file) => {
            if (file === a || file === z) observed.push(file);
            return read(file);
        };
        const result = await sweep();
        assert.equal(result.companionsRemoved, 1);
        assert.equal(existsSync(fallback), false);
        assert.deepEqual(observed, expected);
        assert.equal(existsSync(a), true);
        assert.equal(existsSync(z), true);
    });
});

test("empty-session snapshots still collect old orphans but keep fresh stores", async () => {
    await fixture(async ({ companion, sweep }) => {
        const old = companion("_unknown/old.content-store.json");
        const fresh = companion("_unknown/new.content-store.json", undefined, false);
        const result = await sweep();
        assert.equal(result.companionsRemoved, 1);
        assert.equal(result.kept, 1);
        assert.equal(existsSync(old), false);
        assert.equal(existsSync(fresh), true);
    });
});

test("each sweep rebuilds its lookup from the current filesystem snapshot", async () => {
    await fixture(async ({ session, companion, sweep }) => {
        const live = session("openai/host_abc.json");
        const content = companion("_unknown/abc.content-store.json");
        assert.equal((await sweep()).companionsRemoved, 0);
        rmSync(live);
        assert.equal((await sweep()).companionsRemoved, 1);
        assert.equal(existsSync(content), false);
    });
});

test("AC-R2-1: GC co-deletes retrieve/text/<dir> (with twin guard), sweeps stale text dirs and legacy flat retrieve/*.txt without touching img/ or text/", async () => {
    const caseDir = mkdtempSync(path.join(root, "r2-1-file-gc-"));
    const sessionDir = path.join(caseDir, "sessions");
    const retrieveRoot = path.join(caseDir, "retrieve");
    const imgRoot = path.join(retrieveRoot, "img");
    const textRoot = path.join(retrieveRoot, "text");
    const store = new SessionStore({ dir: sessionDir });
    const oldDate = new Date(now - 10 * day);
    const freshDate = new Date(now);
    const writeSessionFile = (id: string, protocol: string | undefined, old: boolean) => {
        const file = path.join(sessionDir, relPathFor(id, protocol, "https://api.example.test"));
        mkdirSync(path.dirname(file), { recursive: true });
        const savedAt = old ? now - 10 * day : now;
        writeFileSync(file, JSON.stringify({ version: 1, id, savedAt, state: { blocks: [] }, contextTokens: 12 }));
        utimesSync(file, new Date(savedAt), new Date(savedAt));
        return file;
    };
    const writeTextExport = (dirName: string, ref: string, old: boolean) => {
        const folder = path.join(textRoot, dirName);
        mkdirSync(folder, { recursive: true });
        const file = path.join(folder, `${ref}.txt`);
        writeFileSync(file, `export-${dirName}-${ref}`, "utf8");
        const at = old ? oldDate : freshDate;
        utimesSync(file, at, at);
        utimesSync(folder, at, at);
        return { folder, file };
    };
    try {
        // 1. Expired single session with fresh text export dir → co-deleted
        const deadId = "acct/dead-text-session";
        const deadSessionFile = writeSessionFile(deadId, undefined, true);
        const deadText = writeTextExport(restoreExportDirName(deadId), "m00003", false);

        // 2. Migrated twin (stale _unknown + fresh anthropic) → stale session deleted, fresh text export kept
        const twinId = "migrated-text-twin";
        const twinStale = writeSessionFile(twinId, undefined, true);
        const twinLive = writeSessionFile(twinId, "anthropic", false);
        const twinText = writeTextExport(restoreExportDirName(twinId), "m00004", false);

        // 3. Stale vs fresh orphan text export directories
        const staleOrphanText = writeTextExport("orphan-stale-dir", "m00005", true);
        const freshOrphanText = writeTextExport("orphan-fresh-dir", "m00006", false);

        // 4. Legacy flat retrieve/*.txt (stale deleted, fresh kept, non-.txt kept, img/ & text/ untouched)
        mkdirSync(path.join(imgRoot, "live-img-dir"), { recursive: true });
        const liveImgFile = path.join(imgRoot, "live-img-dir", "m00001.png");
        writeFileSync(liveImgFile, "png-bytes");
        utimesSync(path.join(imgRoot, "live-img-dir"), freshDate, freshDate);
        utimesSync(imgRoot, oldDate, oldDate);

        const legacyOldTxt = path.join(retrieveRoot, "m00001.txt");
        const legacyFreshTxt = path.join(retrieveRoot, "m00002.txt");
        const legacyOtherFile = path.join(retrieveRoot, "keep-me.bin");
        writeFileSync(legacyOldTxt, "old flat export");
        writeFileSync(legacyFreshTxt, "fresh flat export");
        writeFileSync(legacyOtherFile, "non-txt artifact");
        utimesSync(legacyOldTxt, oldDate, oldDate);
        utimesSync(legacyFreshTxt, freshDate, freshDate);
        utimesSync(legacyOtherFile, oldDate, oldDate);

        const res = await gcSessionFiles({
            dir: sessionDir,
            store,
            now,
            imgRoot,
            textRoot,
            legacyRetrieveRoot: retrieveRoot,
        });

        assert.equal(res.removed, 2, "expired single session + stale twin removed");
        assert.equal(res.textDirsRemoved, 2, "1 co-deleted + 1 stale orphan text dir removed");
        assert.equal(res.legacyRetrieveFilesRemoved, 1, "only stale legacy flat .txt removed");
        assert.equal(existsSync(deadSessionFile), false);
        assert.equal(existsSync(deadText.folder), false, "deleted session text export dir co-deleted");
        assert.equal(existsSync(twinStale), false);
        assert.equal(existsSync(twinLive), true);
        assert.equal(existsSync(twinText.file), true, "surviving twin keeps fresh text export");
        assert.equal(existsSync(staleOrphanText.folder), false, "stale orphan text dir swept");
        assert.equal(existsSync(freshOrphanText.file), true, "fresh orphan text dir kept");
        assert.equal(existsSync(legacyOldTxt), false, "stale legacy retrieve/*.txt swept");
        assert.equal(existsSync(legacyFreshTxt), true, "fresh legacy retrieve/*.txt kept");
        assert.equal(existsSync(legacyOtherFile), true, "non-.txt file in retrieve/ untouched");
        assert.equal(existsSync(liveImgFile), true, "retrieve/img/ directory never touched by legacy .txt sweep");
        assert.equal(existsSync(textRoot), true, "retrieve/text/ root never touched by legacy .txt sweep");
    } finally {
        store.closeQuietly();
    }
});

test("AC-R2-1: pure-SQLite GC co-deletes retrieve/text/<dir> for removed unified sessions while preserving fresh/compressed sessions", async () => {
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const caseDir = mkdtempSync(path.join(root, "r2-1-sqlite-gc-"));
    const sessionDir = path.join(caseDir, "sessions");
    const retrieveRoot = path.join(caseDir, "retrieve");
    const imgRoot = path.join(retrieveRoot, "img");
    const textRoot = path.join(retrieveRoot, "text");
    mkdirSync(sessionDir, { recursive: true });
    process.env.BILI_STORAGE_UNIFIED = "sqlite";
    let store: SessionStore | null = null;
    try {
        store = new SessionStore({ dir: sessionDir, debounceMs: 0, enabled: true });
        assert.equal(store.isUnifiedAuthoritative(), true);

        const sqlNow = Date.now();
        const oldTs = sqlNow - 10 * day;
        const makeSqlSession = (id: string, lastSeen: number, compressed: boolean) => {
            const s = createSession(id);
            s.lastSeen = lastSeen;
            s.state = createInitialState();
            if (compressed) {
                s.state.blocks.push({
                    blockId: "b1",
                    runId: "r1",
                    tier: 1,
                    topic: "kept",
                    summary: "summary",
                    directMessageIds: ["m1"],
                    effectiveMessageIds: ["m1"],
                    directBlockIds: [],
                    createdAt: lastSeen,
                    survivedCount: 0,
                    generation: "young",
                    active: true,
                    compressedTokens: 100,
                });
            }
            s.stats.contextTokens = 200;
            return s;
        };

        const oldUncomp = makeSqlSession("sql/expired-uncomp", oldTs, false);
        const oldComp = makeSqlSession("sql/expired-comp", oldTs, true);
        const freshUncomp = makeSqlSession("sql/fresh-uncomp", sqlNow, false);
        await store.writeNow(oldUncomp);
        await store.writeNow(oldComp);
        await store.writeNow(freshUncomp);
        store.closeQuietly();
        store = null;

        const db = new DatabaseSync(path.join(sessionDir, "index.db"));
        try {
            db.prepare("UPDATE sessions SET updated_at = ? WHERE session_id IN (?, ?)").run(oldTs, oldUncomp.id, oldComp.id);
        } finally {
            db.close();
        }

        // Plant fresh text export dirs for all three sessions so only co-deletion (not age sweep) removes oldUncomp's dir
        const plantText = (id: string) => {
            const folder = path.join(textRoot, restoreExportDirName(id));
            mkdirSync(folder, { recursive: true });
            const file = path.join(folder, "m00003.txt");
            writeFileSync(file, `text-${id}`, "utf8");
            utimesSync(folder, new Date(sqlNow), new Date(sqlNow));
            return { folder, file };
        };
        const oldUncompText = plantText(oldUncomp.id);
        const oldCompText = plantText(oldComp.id);
        const freshUncompText = plantText(freshUncomp.id);

        store = new SessionStore({ dir: sessionDir, debounceMs: 0, enabled: true });
        const res = await gcSessionFiles({
            dir: sessionDir,
            store,
            now: sqlNow,
            imgRoot,
            textRoot,
            legacyRetrieveRoot: retrieveRoot,
            forceEnabled: true,
            maxAgeDays: 7,
        });

        assert.equal(res.unifiedRemoved, 1, "only expired uncompressed unified session removed");
        assert.equal(res.textDirsRemoved, 1, "expired unified session text export dir co-deleted");
        assert.equal(existsSync(oldUncompText.folder), false, "removed SQLite session's text export dir deleted");
        assert.equal(existsSync(oldCompText.file), true, "compressed SQLite session's text export preserved");
        assert.equal(existsSync(freshUncompText.file), true, "fresh SQLite session's text export preserved");
    } finally {
        store?.closeQuietly();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
    }
});

test("legacy file GC avoids rawInputTokens+companion double-counting and caps oversized uncompressed sessions via maxAgeDaysWithBlocks", async () => {
    const prevMaxTok = process.env.BILI_SESSION_GC_MAX_TOKENS;
    process.env.BILI_SESSION_GC_MAX_TOKENS = "1000";
    try {
        await fixture(async ({ write, store, dir }) => {
            const age5d = now - 5 * day;
            const age8d = now - 8 * day;
            const writeAged = (name: string, payload: unknown, ts: number) => {
                const full = write(name, payload, true);
                const d = new Date(ts);
                utimesSync(full, d, d);
                return full;
            };
            const store600Tok = { version: 1, byHash: { h1: "word ".repeat(600) }, byRef: {} };
            const store1500Tok = { version: 1, byHash: { h2: "word ".repeat(1500) }, byRef: {} };

            // 1. rawInputTokens=800 + companion~600 (sum 1400 > 1000, max 800 <= 1000) -> removed at 5d (>4d).
            const noDouble = writeAged("openai/no-double.json", {
                version: 1, id: "no-double", savedAt: age5d, state: { blocks: [] },
                stats: { contextTokens: 300 }, metadata: { rawInputTokens: 800 },
            }, age5d);
            const noDoubleComp = writeAged("openai/no-double.content-store.json", store600Tok, age5d);

            // 2. Absent rawInputTokens: contextTokens=600 + companion~600 = 1200 > 1000 -> kept at 5d.
            const noRaw = writeAged("openai/no-raw.json", {
                version: 1, id: "no-raw", savedAt: age5d, state: { blocks: [] },
                stats: { contextTokens: 600 }, metadata: {},
            }, age5d);
            writeAged("openai/no-raw.content-store.json", store600Tok, age5d);

            // 3. Oversized uncompressed (rawInputTokens=1500 > 1000): 5d vs 8d.
            const over5d = writeAged("openai/over-5d.json", {
                version: 1, id: "over-5d", savedAt: age5d, state: { blocks: [] },
                stats: { contextTokens: 400 }, metadata: { rawInputTokens: 1500 },
            }, age5d);
            const over8d = writeAged("openai/over-8d.json", {
                version: 1, id: "over-8d", savedAt: age8d, state: { blocks: [] },
                stats: { contextTokens: 400 }, metadata: { rawInputTokens: 1500 },
            }, age8d);
            const over8dComp = writeAged("openai/over-8d.content-store.json", store1500Tok, age8d);

            // Reversed thresholds (maxAgeDays=10, maxAgeDaysWithBlocks=7): 8d oversized must still survive (< max(10,7)).
            const revRes = await gcSessionFiles({
                dir, store, now, forceEnabled: true, maxAgeDays: 10, maxAgeDaysWithBlocks: 7,
                imgRoot: path.join(dir, "retrieve", "img"),
                textRoot: path.join(dir, "retrieve", "text"),
                legacyRetrieveRoot: path.join(dir, "retrieve"),
            });
            assert.equal(revRes.removed, 0, "oversized uncompressed session must not expire earlier than maxAgeDays");
            assert.equal(existsSync(over8d), true);

            // Standard dual thresholds (maxAgeDays=4, maxAgeDaysWithBlocks=7):
            // removes no-double (5d, not double-counted) and over-8d (8d >= 7d cap); keeps no-raw (5d) and over-5d (5d).
            const res = await gcSessionFiles({
                dir, store, now, forceEnabled: true, maxAgeDays: 4, maxAgeDaysWithBlocks: 7,
                imgRoot: path.join(dir, "retrieve", "img"),
                textRoot: path.join(dir, "retrieve", "text"),
                legacyRetrieveRoot: path.join(dir, "retrieve"),
            });
            assert.equal(res.removed, 2);
            assert.equal(existsSync(noDouble), false);
            assert.equal(existsSync(noDoubleComp), false);
            assert.equal(existsSync(over8d), false);
            assert.equal(existsSync(over8dComp), false);
            assert.equal(existsSync(noRaw), true);
            assert.equal(existsSync(over5d), true);
        });
    } finally {
        if (prevMaxTok === undefined) delete process.env.BILI_SESSION_GC_MAX_TOKENS;
        else process.env.BILI_SESSION_GC_MAX_TOKENS = prevMaxTok;
    }
});
