import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Jimp } from "jimp";
import { createCore, defaultConfig } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { renameWithRetrySync, unlinkWithRetrySync } from "../src/fs-retry.ts";
import { imageRescaleMaxDim } from "../src/knobs.ts";
import { storagePragmas } from "../src/storage/schema-ddl.ts";
import { UnifiedStore, verifySqliteBackupQuickCheck } from "../src/storage/store.ts";
import { checkBackupDiskSpaceSync, runVacuumBackupInWorker } from "../src/storage/backup-worker.ts";
import { pruneCorruptDbSiblings } from "../src/storage-backup-repair.ts";
import { SessionStore } from "../src/persist.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import { decompressExportDir, sweepDecompressExports } from "../src/decompress-export.ts";
import { applyImageRescalePass, clearRescaleEncodeCache } from "../src/image-rescale.ts";
import { rescaleImageInWorker, resolveJimpModulePath } from "../src/image-rescale-worker.ts";
import { writeRestoredImage } from "../src/image-restore.ts";
import { getSession } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

function makeTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeNoisyImage(width: number, height: number, transparentCorners = false): InstanceType<typeof Jimp> {
    const img = new Jimp({ width, height, color: 0xffffffff });
    const data = img.bitmap.data;
    let seed = 0x12345678;
    for (let i = 0; i < data.length; i += 4) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        data[i] = seed & 0xff;
        data[i + 1] = (seed >>> 8) & 0xff;
        data[i + 2] = (seed >>> 16) & 0xff;
        data[i + 3] = 255;
    }
    if (transparentCorners) {
        for (const [cx, cy] of [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]] as const) {
            data[(cy * width + cx) * 4 + 3] = 0;
        }
    }
    return img;
}

function makeUiNoisyBmpImage(width: number, height: number): InstanceType<typeof Jimp> {
    // 50% flat dark UI background (>= 0.35 top8ColorCoverage -> lossless "ui" path under Wave 4.7)
    // + 50% high-entropy region so PNG stays representative while BMP->PNG downscale still saves heavily.
    const img = makeNoisyImage(width, height);
    const data = img.bitmap.data;
    const flatRows = Math.floor(height / 2);
    for (let y = 0; y < flatRows; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            data[i] = 0x1e;
            data[i + 1] = 0x1e;
            data[i + 2] = 0x1e;
            data[i + 3] = 255;
        }
    }
    return img;
}

// =========================================================================
// 1. fs-retry.ts — Windows transient lock backoff (EBUSY/EPERM/EACCES)
// =========================================================================

test("fs-retry: renameWithRetrySync and unlinkWithRetrySync retry transient EBUSY/EPERM and throw immediately on ENOENT", (t) => {
    const dir = makeTempDir("bili-2c-retry-");
    try {
        const src = path.join(dir, "a.tmp");
        const dst = path.join(dir, "a.final");
        fs.writeFileSync(src, "hello", "utf8");

        const realRename = fs.renameSync.bind(fs);
        let renameCalls = 0;
        t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
            renameCalls++;
            if (renameCalls <= 2) {
                const err = new Error("busy") as NodeJS.ErrnoException;
                err.code = renameCalls === 1 ? "EBUSY" : "EPERM";
                throw err;
            }
            return realRename(from, to);
        });
        renameWithRetrySync(src, dst, 5);
        assert.equal(renameCalls, 3, "should succeed on 3rd attempt after EBUSY + EPERM");
        assert.equal(fs.readFileSync(dst, "utf8"), "hello");

        const realUnlink = fs.unlinkSync.bind(fs);
        let unlinkCalls = 0;
        t.mock.method(fs, "unlinkSync", (target: fs.PathLike) => {
            unlinkCalls++;
            if (unlinkCalls === 1) {
                const err = new Error("access denied") as NodeJS.ErrnoException;
                err.code = "EACCES";
                throw err;
            }
            return realUnlink(target);
        });
        unlinkWithRetrySync(dst, 5);
        assert.equal(unlinkCalls, 2, "should retry EACCES once and unlink");
        assert.equal(fs.existsSync(dst), false);

        // Non-transient ENOENT must throw on the very first attempt without retrying.
        let enoentCalls = 0;
        t.mock.method(fs, "unlinkSync", () => {
            enoentCalls++;
            const err = new Error("no such file") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
        });
        assert.throws(() => unlinkWithRetrySync(path.join(dir, "missing.txt"), 5), { code: "ENOENT" });
        assert.equal(enoentCalls, 1, "ENOENT must not trigger retries");
    } finally {
        rmrf(dir);
    }
});

// =========================================================================
// 2. SQLite Windows tuning: pragmas, composite index, optimize, retired GC
// =========================================================================

test("SQLite Windows tuning: storagePragmas gates wal_autocheckpoint, omits mmap_size, adds temp_store & cache_size, creates idx_sessions_status_updated", () => {
    const pUnbounded = storagePragmas(0);
    assert.ok(pUnbounded.includes("PRAGMA temp_store = MEMORY"));
    assert.ok(pUnbounded.includes("PRAGMA cache_size = -65536"));
    assert.ok(pUnbounded.includes("PRAGMA wal_autocheckpoint = 4000"));
    assert.equal(pUnbounded.some((p) => /mmap_size/i.test(p)), false, "mmap_size must stay omitted on Windows");

    const pCapped = storagePragmas(32 * 1024 * 1024);
    assert.ok(pCapped.includes(`PRAGMA journal_size_limit = ${32 * 1024 * 1024}`));
    assert.equal(pCapped.some((p) => /wal_autocheckpoint/i.test(p)), false, "positive journal_size_limit must retain default wal_autocheckpoint (1000)");

    const dir = makeTempDir("bili-2c-sqlite-");
    const dbPath = path.join(dir, "index.db");
    try {
        const store = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
        store.close();
        const ro = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const idx = ro
                .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_status_updated'")
                .get() as { name?: string } | undefined;
            assert.equal(idx?.name, "idx_sessions_status_updated");
        } finally {
            ro.close();
        }
    } finally {
        rmrf(dir);
    }
});

test("store-gc: reclaims >24h retired large text messages with PRAGMA foreign_keys = ON while sparing <24h, small, block-covered, and media rows", () => {
    const dir = makeTempDir("bili-2c-retired-gc-");
    const dbPath = path.join(dir, "index.db");
    const archiveDir = path.join(dir, "archive");
    try {
        const store = UnifiedStore.open(dbPath, undefined, { backgroundIntegrity: false });
        try {
            const now = Date.now();
            const oldRetiredAt = now - 30 * 3600 * 1000; // 30h ago (> 24h)
            const recentRetiredAt = now - 2 * 3600 * 1000; // 2h ago (< 24h)
            const msgJson = (id: string, text: string) => JSON.stringify({ id, role: "user", contentType: "message", text });
            const bigOld = msgJson("m-old-big", "OLD-LARGE-TEXT-".repeat(1500)); // > 16 KiB
            const bigRecent = msgJson("m-recent-big", "RECENT-LARGE-TEXT-".repeat(1500)); // > 16 KiB
            const smallOld = msgJson("m-old-small", "small-old-text"); // < 16 KiB
            const bigBlockCovered = msgJson("m-block-big", "BLOCK-COVERED-LARGE-".repeat(1500)); // > 16 KiB
            const bigMedia = msgJson("m-media-big", "MEDIA-ATTACHED-LARGE-".repeat(1500)); // > 16 KiB

            const raw = new DatabaseSync(dbPath);
            try {
                raw.exec("PRAGMA foreign_keys = ON");
                raw.prepare(
                    `INSERT INTO sessions (session_id, status, created_at, updated_at) VALUES (?, 'active', ?, ?)`,
                ).run("s-ret", now - 48 * 3600 * 1000, now);

                const insContent = raw.prepare(
                    "INSERT INTO content (hash, byte_len, refcount, algo, bytes) VALUES (?, ?, 1, 'sha256', ?)",
                );
                const insMsg = raw.prepare(
                    "INSERT INTO messages (session_id, seq, msg_id, role, kind, content_hash, identity, retired_at) VALUES (?, ?, ?, 'user', 'message', ?, ?, ?)",
                );

                insContent.run("h-old-big", Buffer.byteLength(bigOld), Buffer.from(bigOld));
                insMsg.run("s-ret", 1, "m-old-big", "h-old-big", "m-old-big", oldRetiredAt);

                insContent.run("h-recent-big", Buffer.byteLength(bigRecent), Buffer.from(bigRecent));
                insMsg.run("s-ret", 2, "m-recent-big", "h-recent-big", "m-recent-big", recentRetiredAt);

                insContent.run("h-old-small", Buffer.byteLength(smallOld), Buffer.from(smallOld));
                insMsg.run("s-ret", 3, "m-old-small", "h-old-small", "m-old-small", oldRetiredAt);

                insContent.run("h-block-big", Buffer.byteLength(bigBlockCovered), Buffer.from(bigBlockCovered));
                insMsg.run("s-ret", 4, "m-block-big", "h-block-big", "m-block-big", oldRetiredAt);
                insContent.run("h-block-sum", 12, Buffer.from("block-summary"));
                raw.prepare(
                    `INSERT INTO blocks (block_id, session_id, ord, start_seq, end_seq, tier, summary_hash, active, created_at, covered_hash, payload_json)
                     VALUES ('b1', 's-ret', 0, 4, 4, 1, 'h-block-sum', 1, ?, 'cov', ?)`,
                ).run(now, JSON.stringify({ blockId: "b1", tier: 1, active: true }));

                insContent.run("h-media-big", Buffer.byteLength(bigMedia), Buffer.from(bigMedia));
                insContent.run("h-media-blob", 8, Buffer.from("pngbytes"));
                insMsg.run("s-ret", 5, "m-media-big", "h-media-big", "m-media-big", oldRetiredAt);
                raw.prepare("INSERT INTO message_media (session_id, seq, media_hash) VALUES ('s-ret', 5, 'h-media-blob')").run();
            } finally {
                raw.close();
            }

            const res = store.gc({ archiveAfterDays: 0, archiveDir, now });
            assert.ok(res.contentRowsDeleted >= 1, "retired >24h large text content row should be deleted");
            const proj = store.verifyProjections("s-ret");
            assert.equal(proj.ok, true, `verifyProjections must pass after retired-gc placeholder substitution: ${JSON.stringify(proj)}`);
        } finally {
            store.close();
        }

        const check = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const fk = check.prepare("PRAGMA foreign_key_check").all();
            assert.equal(fk.length, 0, "foreign_key_check must pass with 0 violations");

            assert.equal(check.prepare("SELECT 1 FROM content WHERE hash = 'h-old-big'").get(), undefined, "old large text blob must be released");
            const repointed = check
                .prepare("SELECT m.content_hash, c.bytes FROM messages m JOIN content c ON c.hash = m.content_hash WHERE m.session_id = 's-ret' AND m.seq = 1")
                .get() as { content_hash: string; bytes: Uint8Array };
            assert.equal(Buffer.from(repointed.bytes).toString("utf8"), "[retired-gc]");

            assert.ok(check.prepare("SELECT 1 FROM content WHERE hash = 'h-recent-big'").get(), "<24h retired large text stays intact");
            assert.ok(check.prepare("SELECT 1 FROM content WHERE hash = 'h-old-small'").get(), "<16KiB retired text stays intact");
            assert.ok(check.prepare("SELECT 1 FROM content WHERE hash = 'h-block-big'").get(), "active-block covered row stays intact");
            assert.ok(check.prepare("SELECT 1 FROM content WHERE hash = 'h-media-big'").get(), "media-attached row stays intact");
        } finally {
            check.close();
        }
    } finally {
        rmrf(dir);
    }
});

// =========================================================================
// 3. Worker VACUUM INTO backup + 1.5x disk gate + single-flight + corrupt cap
// =========================================================================

test("backup-worker: checkBackupDiskSpaceSync enforces 1.5x headroom, runVacuumBackupInWorker produces valid snapshot, unifiedBackupAsync is single-flight", async (t) => {
    const dir = makeTempDir("bili-2c-backup-");
    const dbPath = path.join(dir, "index.db");
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    let sessionStore: SessionStore | undefined;
    try {
        sessionStore = new SessionStore({ dir, debounceMs: 0, backgroundIntegrity: false });
        const s = getSession(`s-bk-${Date.now()}`);
        s.meta.protocol = "google";
        await sessionStore.writeNow(s);
        await sessionStore.flushAll();

        // Disk space check fails with readable MiB message when free space < 1.5x DB size.
        const dbBytes = fs.statSync(dbPath).size;
        t.mock.method(fs, "statfsSync", () => ({
            type: 0,
            bsize: 4096,
            blocks: 100,
            bfree: 1,
            bavail: 1, // 4 KiB available << 1.5x dbBytes
            files: 100,
            ffree: 100,
        }));
        assert.ok(dbBytes > 4096);
        assert.throws(() => checkBackupDiskSpaceSync(path.join(dir, "backups"), dbPath), /insufficient disk space.*MiB available.*MiB/);
        t.mock.restoreAll();

        // Worker VACUUM INTO produces a quick_check-verified snapshot.
        const workerOut = path.join(dir, "backups", "worker-snap.db");
        await runVacuumBackupInWorker(dbPath, workerOut, 30_000);
        assert.equal(verifySqliteBackupQuickCheck(workerOut).ok, true);

        // unifiedBackupAsync single-flight lock rejects concurrent backup cleanly.
        const dst1 = path.join(dir, "backups", "async-1.db");
        const dst2 = path.join(dir, "backups", "async-2.db");
        const [r1, r2] = await Promise.all([
            sessionStore.unifiedBackupAsync(dst1),
            sessionStore.unifiedBackupAsync(dst2),
        ]);
        assert.equal(r1.ok, true, `first async backup should succeed: ${r1.error ?? ""}`);
        assert.equal(r2.ok, false, "concurrent second async backup must be rejected");
        assert.equal(r2.inProgress, true, "concurrent rejection flags inProgress=true");
        assert.equal(verifySqliteBackupQuickCheck(dst1).ok, true);

        // unifiedCompactAsync and unifiedBackupAsync share mutual exclusion from the very first tick (no setImmediate race).
        const dst3 = path.join(dir, "backups", "async-during-compact.db");
        const compactP = sessionStore.unifiedCompactAsync({ vacuum: "none", batchSize: 10 });
        const concurrentBk = await sessionStore.unifiedBackupAsync(dst3);
        const compactRes = await compactP;
        assert.equal(compactRes.ok, true, `async compact should succeed: ${compactRes.error ?? ""}`);
        assert.equal(concurrentBk.ok, false, "concurrent backup during compact must be rejected");
        assert.equal(concurrentBk.inProgress, true, "concurrent backup during compact must report inProgress=true");
        assert.equal(fs.existsSync(dst3), false, "rejected concurrent backup must not write target file");
    } finally {
        sessionStore?.closeQuietly();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        rmrf(dir);
    }
});

test("pruneCorruptDbSiblings retains only newest 1 index.db.corrupt-* set and deletes older siblings (-wal/-shm/.chk)", () => {
    const dir = makeTempDir("bili-2c-corrupt-cap-");
    try {
        const dbPath = path.join(dir, "index.db");
        const oldBase = `${dbPath}.corrupt-20260101-010000`;
        const midBase = `${dbPath}.corrupt-20260102-010000`;
        const newBase = `${dbPath}.corrupt-20260103-010000`;
        const createSet = (base: string, mtimeSec: number) => {
            for (const f of [base, `${base}-wal`, `${base}-shm`, `${base}.chk`]) {
                fs.writeFileSync(f, "x");
                fs.utimesSync(f, mtimeSec, mtimeSec);
            }
        };
        createSet(oldBase, 1_700_000_000);
        createSet(midBase, 1_700_010_000);
        createSet(newBase, 1_700_020_000);

        const removed = pruneCorruptDbSiblings(dbPath, newBase, 1);
        assert.equal(removed.length, 8, "2 older corrupt sets x 4 companion files removed");
        assert.equal(fs.existsSync(oldBase), false);
        assert.equal(fs.existsSync(`${oldBase}-wal`), false);
        assert.equal(fs.existsSync(`${midBase}.chk`), false);
        assert.equal(fs.existsSync(newBase), true);
        assert.equal(fs.existsSync(`${newBase}-wal`), true);
        assert.equal(fs.existsSync(`${newBase}-shm`), true);
        assert.equal(fs.existsSync(`${newBase}.chk`), true);
    } finally {
        rmrf(dir);
    }
});

// =========================================================================
// 4. Pure-SQLite boot/GC fast-path & <stateDir>/retrieve/decompress/ GC
// =========================================================================

test("pure-sqlite boot skips legacy JSON walk and session-gc sweeps stale decompress exports", async () => {
    const dir = makeTempDir("bili-2c-puresqlite-");
    const stateRoot = path.join(dir, "state");
    const sessionsRoot = path.join(dir, "sessions");
    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevXdg = process.env.XDG_STATE_HOME;
    process.env.BILI_STORAGE_UNIFIED = "full";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.XDG_STATE_HOME = stateRoot;
    let store1: SessionStore | undefined;
    let store2: SessionStore | undefined;
    try {
        store1 = new SessionStore({ dir: sessionsRoot, debounceMs: 0, backgroundIntegrity: false });
        const s = getSession(`pure-boot-${Date.now()}`);
        s.meta.protocol = "google";
        await store1.writeNow(s);
        await store1.flushAll();
        store1.closeQuietly();
        store1 = undefined;

        // Reopen and boot in pure-sqlite mode (no legacy .json files exist).
        store2 = new SessionStore({ dir: sessionsRoot, debounceMs: 0, backgroundIntegrity: false });
        const loaded = await store2.boot();
        assert.equal(loaded.has(s.id), true, "pure-sqlite boot hydrates session directly from SQLite");

        // Plant stale + fresh decompress exports in <stateDir>/retrieve/decompress/
        const decDir = decompressExportDir();
        fs.mkdirSync(decDir, { recursive: true });
        const staleFile = path.join(decDir, "acp-decompress-b1-old.txt");
        const freshFile = path.join(decDir, "acp-decompress-b2-fresh.txt");
        fs.writeFileSync(staleFile, "stale-decompress-payload");
        fs.writeFileSync(freshFile, "fresh-decompress-payload");
        const now = Date.now();
        const staleAt = new Date(now - 10 * 86_400_000);
        fs.utimesSync(staleFile, staleAt, staleAt);

        const gcRes = await gcSessionFiles({ dir: sessionsRoot, store: store2, now, forceEnabled: true, maxAgeDays: 7 });
        assert.equal(gcRes.decompressFilesRemoved, 1, "session-gc must remove stale decompress export");
        assert.equal(fs.existsSync(staleFile), false);
        assert.equal(fs.existsSync(freshFile), true);

        // Quota cap sweep test
        const extra1 = path.join(decDir, "acp-decompress-b3-a.txt");
        const extra2 = path.join(decDir, "acp-decompress-b4-b.txt");
        fs.writeFileSync(extra1, "a".repeat(200));
        fs.writeFileSync(extra2, "b".repeat(200));
        const quota = await sweepDecompressExports({ dir: decDir, now, ttlMs: 30 * 86_400_000, maxFiles: 1 });
        assert.equal(quota.removed, 2, "quota sweep prunes down to maxFiles=1");
    } finally {
        store1?.closeQuietly();
        store2?.closeQuietly();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdg;
        rmrf(dir);
    }
});

// =========================================================================
// 5. Image rescale default 1536, Worker offload, scale>=1 PNG skip, BMP->PNG, image-restore cache
// =========================================================================

test("knobs & image-rescale-worker: default maxDim is 1536, resolves filesystem jimp path, scales oversized PNG, skips already-compressed <=maxDim PNG, converts downscaled BMP to PNG", async () => {
    const prevMaxDim = process.env.BILI_IMAGE_RESCALE_MAX_DIM;
    delete process.env.BILI_IMAGE_RESCALE_MAX_DIM;
    clearRescaleEncodeCache();
    try {
        assert.equal(imageRescaleMaxDim(), 1536, "IMAGE_RESCALE_DEFAULT_MAX_DIM must be 1536");

        const jimpPath = resolveJimpModulePath();
        assert.ok(jimpPath && path.isAbsolute(jimpPath) && !jimpPath.startsWith("file://"), `jimpPath must be filesystem absolute path, got ${String(jimpPath)}`);

        // 1a. Oversized transparent PNG downscales cleanly inside the Worker thread and stays lossless PNG.
        const bigPngBuf = await makeNoisyImage(2048, 1024, true).getBuffer("image/png");
        const bigRes = await rescaleImageInWorker({
            mime: "image/png",
            b64: bigPngBuf.toString("base64"),
            origBytes: bigPngBuf.length,
            maxDim: 1536,
            keepRatio: 0.8,
            jpegQuality: 80,
            triggerBytes: 100 * 1024,
        });
        assert.ok(bigRes !== null, "2048x1024 transparent noisy PNG should downscale in worker");
        assert.equal(bigRes.width, 1536);
        assert.equal(bigRes.height, 768);
        assert.equal(bigRes.mime, "image/png");
        assert.ok(bigRes.newBytes < bigPngBuf.length * 0.8);

        // 1b. Oversized opaque high-entropy PNG takes Wave 4.7 perceptual photo path -> valid JPEG.
        const bigOpaquePngBuf = await makeNoisyImage(2048, 1024).getBuffer("image/png");
        const bigOpaqueRes = await rescaleImageInWorker({
            mime: "image/png",
            b64: bigOpaquePngBuf.toString("base64"),
            origBytes: bigOpaquePngBuf.length,
            maxDim: 1536,
            keepRatio: 0.8,
            jpegQuality: 80,
            triggerBytes: 100 * 1024,
        });
        assert.ok(bigOpaqueRes !== null, "2048x1024 opaque noisy PNG should downscale in worker");
        assert.equal(bigOpaqueRes.width, 1536);
        assert.equal(bigOpaqueRes.height, 768);
        assert.equal(bigOpaqueRes.mime, "image/jpeg");
        assert.ok(bigOpaqueRes.newBytes < bigOpaquePngBuf.length * 0.8);

        // 2. Already-compressed non-photo PNG within maxDim (scale >= 1, < 3.5 bytes/px) skips pointless re-encode.
        const withinPngBuf = await makeNoisyImage(600, 600, true).getBuffer("image/png");
        assert.ok(withinPngBuf.length > 100 * 1024 && withinPngBuf.length < 600 * 600 * 3.5);
        const skipped = await rescaleImageInWorker({
            mime: "image/png",
            b64: withinPngBuf.toString("base64"),
            origBytes: withinPngBuf.length,
            maxDim: 1536,
            keepRatio: 0.8,
            jpegQuality: 80,
            triggerBytes: 100 * 1024,
        });
        assert.equal(skipped, null, "compressed non-photo PNG already within maxDim must skip re-encoding");

        // 3. Oversized UI BMP downscales and outputs image/png (both in worker and on egress carrier MIME).
        const bigBmpBuf = await makeUiNoisyBmpImage(2000, 800).getBuffer("image/bmp");
        const session = getSession(`img-bmp-${Date.now()}`);
        const core = createCore();
        const cfg = defaultConfig(200_000);
        const msg: BiliMessage = {
            id: "m-bmp-1",
            role: "user",
            contentType: "text",
            text: "[image]",
            rawAnthropicBlock: {
                type: "image",
                source: { type: "base64", media_type: "image/bmp", data: bigBmpBuf.toString("base64") },
            },
        };
        const turn = core.processTurn({ messages: [msg], state: session.state, config: cfg, tokenCount: 1000, renderTags: "text-only" });
        session.state = turn.state;
        const out = await applyImageRescalePass([msg], { session, sessionId: session.id, maxDim: 1000, toolArmed: true, log: () => {} });
        assert.equal(out.length, 2, "rescaled BMP emits image + annotation");
        const block = out[0]!.rawAnthropicBlock as { source: { media_type: string; data: string } };
        assert.equal(block.source.media_type, "image/png", "carrier media_type updated from image/bmp to image/png");
        const outBytes = Buffer.from(block.source.data, "base64");
        assert.deepEqual(outBytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]), "output carries PNG magic bytes");
    } finally {
        clearRescaleEncodeCache();
        if (prevMaxDim === undefined) delete process.env.BILI_IMAGE_RESCALE_MAX_DIM;
        else process.env.BILI_IMAGE_RESCALE_MAX_DIM = prevMaxDim;
    }
});

test("image-restore: writeRestoredImage skips base64 decoding when target exists on disk via b64->sha256 cache, and still repairs truncated files", (t) => {
    const scratch = makeTempDir("bili-2c-restore-");
    const prevXdg = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = scratch;
    try {
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
        const b64 = pngBytes.toString("base64");
        const sid = `sess-fast-${Date.now()}`;

        const p1 = writeRestoredImage("m00001", 0, { mediaType: "image/png", b64, bytes: pngBytes.length }, sid);
        assert.ok(p1 && fs.existsSync(p1));
        assert.deepEqual(fs.readFileSync(p1), pngBytes);

        // Spy on Buffer.from — second call must hit digest cache + statSync and skip base64 decoding.
        const origFrom = Buffer.from.bind(Buffer);
        let base64Decodes = 0;
        t.mock.method(Buffer, "from", (...args: unknown[]) => {
            if (args[0] === b64 && args[1] === "base64") base64Decodes++;
            return (origFrom as (...a: unknown[]) => Buffer)(...args);
        });

        const p2 = writeRestoredImage("m00001", 0, { mediaType: "image/png", b64, bytes: pngBytes.length }, sid);
        assert.equal(p2, p1);
        assert.equal(base64Decodes, 0, "repeat writeRestoredImage must skip Buffer.from(b64, 'base64') when file already exists");

        // Truncating the file forces fallback decode and repairs it.
        fs.writeFileSync(p1, pngBytes.subarray(0, 4));
        const p3 = writeRestoredImage("m00001", 0, { mediaType: "image/png", b64, bytes: pngBytes.length }, sid);
        assert.equal(p3, p1);
        assert.equal(base64Decodes, 1, "truncated file triggers decode & repair");
        assert.deepEqual(fs.readFileSync(p1), pngBytes);
    } finally {
        if (prevXdg === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = prevXdg;
        rmrf(scratch);
    }
});
