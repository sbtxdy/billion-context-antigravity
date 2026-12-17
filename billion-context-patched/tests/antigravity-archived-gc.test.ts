import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.NODE_ENV = "test";

import { assignRefs, createInitialState, emptyRefMap, type CoreMessage } from "acp-kernel";
import { createAntigravityArchivedLookup } from "../src/antigravity-annotations.ts";
import { archivedGcMaxAgeMs, clampArchivedGcMaxAgeHours } from "../src/knobs/storage-diag.ts";
import { gcConfigFromEnv, gcSessionFiles } from "../src/session-gc.ts";
import { SessionStore } from "../src/persist.ts";
import { dropSessionForGc, getSession, type Session } from "../src/session.ts";
import { restoreExportDirName } from "../src/image-restore.ts";

const HOUR_MS = 3_600_000;

function makeTempDir(prefix: string): string {
    return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeAnnotation(dir: string, id: string, content: string | Buffer): string {
    const file = path.join(dir, `${id}.pbtxt`);
    writeFileSync(file, content);
    return file;
}

function makeSessionFixture(
    id: string,
    updatedAt: number,
    opts?: {
        title?: string;
        withBlock?: boolean;
        withCcr?: boolean;
    },
): Session {
    const msgs: CoreMessage[] = [
        { id: `${id}-m1`, role: "user", contentType: "text", text: `msg-${id}-1` },
        { id: `${id}-m2`, role: "assistant", contentType: "text", text: `msg-${id}-2` },
    ];
    const state = createInitialState();
    state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    const blockContents = new Map<string, { one: null; full: { text: string; count: number } }>();
    if (opts?.withBlock) {
        state.blocks = [{
            blockId: "b1",
            runId: "r1",
            tier: 1,
            summary: "folded conversation summary",
            directMessageIds: [`${id}-m1`, `${id}-m2`],
            effectiveMessageIds: [`${id}-m1`, `${id}-m2`],
            directBlockIds: [],
            compressedTokens: 20,
            createdAt: updatedAt,
            survivedCount: 1,
            generation: "young",
            active: true,
            startRef: "m00001",
            endRef: "m00002",
        }];
        state.nextBlockId = 2;
        state.stats.compressionCount = 1;
        blockContents.set("b1", { one: null, full: { text: `full-${id}`, count: 2 } });
    }
    const s = {
        id,
        meta: {
            protocol: "google" as const,
            upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
            ...(opts?.title !== undefined ? { title: opts.title } : {}),
        },
        stats: {
            requests: 2,
            tokensSaved: 0,
            inputTokens: 400,
            cachedTokens: 0,
            outputTokens: 50,
            cacheSamples: 1,
            lastInputTokens: 400,
            contextTokens: 400,
            compressCount: opts?.withBlock ? 1 : 0,
            decompressCount: 0,
            searchCount: 0,
            failedCompressCount: 0,
        },
        state,
        blockContents,
        lastMessages: msgs,
        metadata: { rawInputTokens: 400 },
        inFlight: 0,
        createdAt: updatedAt,
        lastSeen: updatedAt,
        dirty: false,
    } as unknown as Session;
    if (opts?.withCcr) {
        const hash = `h-${id}`;
        s.contentStore = {
            version: 1,
            byHash: { [hash]: "x".repeat(4096) + id },
            byRef: {
                m00001: { hash, kind: "tool_result", toolName: "read_file", storedAt: updatedAt },
            },
        } as unknown as Session["contentStore"];
    }
    return s;
}

function writeLegacyEnvelope(
    dir: string,
    id: string,
    savedAt: number,
    opts?: {
        title?: string;
        blocks?: unknown[];
        withCompanion?: boolean;
    },
): { file: string; companion?: string } {
    const file = path.join(dir, `${id}.json`);
    const envelope = {
        version: 3,
        id,
        savedAt,
        payload: {
            meta: {
                protocol: "google",
                upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
                ...(opts?.title !== undefined ? { title: opts.title } : {}),
            },
            stats: { requests: 2, contextTokens: 500, lastInputTokens: 500 },
            metadata: { rawInputTokens: 500 },
            state: { blocks: opts?.blocks ?? [], nextBlockId: (opts?.blocks?.length ?? 0) + 1 },
        },
    };
    writeFileSync(file, JSON.stringify(envelope), "utf8");
    const mtime = new Date(savedAt);
    utimesSync(file, mtime, mtime);
    let companion: string | undefined;
    if (opts?.withCompanion) {
        companion = path.join(dir, `${id}.content-store.json`);
        writeFileSync(
            companion,
            JSON.stringify({
                version: 1,
                byHash: { [`h-${id}`]: "archived session tool output payload" },
                byRef: {},
            }),
            "utf8",
        );
        utimesSync(companion, mtime, mtime);
    }
    return { file, companion };
}

test("archived GC knobs: clampArchivedGcMaxAgeHours and archivedGcMaxAgeMs resolve, clamp, disable, and fall back safely", () => {
    assert.equal(clampArchivedGcMaxAgeHours(0.2), 1);
    assert.equal(clampArchivedGcMaxAgeHours(-5), 1);
    assert.equal(clampArchivedGcMaxAgeHours(24), 24);
    assert.equal(clampArchivedGcMaxAgeHours(99999), 720);

    // Default = 24h
    assert.equal(archivedGcMaxAgeMs({}, undefined), 24 * HOUR_MS);
    // File value + clamping
    assert.equal(archivedGcMaxAgeMs({}, 12), 12 * HOUR_MS);
    assert.equal(archivedGcMaxAgeMs({}, 0.25), 1 * HOUR_MS);
    assert.equal(archivedGcMaxAgeMs({}, 9999), 720 * HOUR_MS);
    // Env overrides file + clamping
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "10" }, 48), 10 * HOUR_MS);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "0.2" }, undefined), 1 * HOUR_MS);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "99999" }, undefined), 720 * HOUR_MS);
    // Blank env falls through to file / default
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "   " }, 16), 16 * HOUR_MS);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "" }, undefined), 24 * HOUR_MS);
    // Env disable spellings beat file value
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "0" }, 12), null);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "-5" }, 12), null);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "off" }, 12), null);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "OFF" }, 12), null);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "false" }, 12), null);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "disabled" }, 12), null);
    // Invalid env falls back to default 24h (never shadowed by file tier)
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "garbage" }, 12), 24 * HOUR_MS);
    assert.equal(archivedGcMaxAgeMs({ BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS: "NaN" }, 12), 24 * HOUR_MS);
    // File disable values
    assert.equal(archivedGcMaxAgeMs({}, null), null);
    assert.equal(archivedGcMaxAgeMs({}, 0), null);
    assert.equal(archivedGcMaxAgeMs({}, -2), null);

    // Config file integration + gcConfigFromEnv
    const cfgDir = makeTempDir("bili-archived-cfg-");
    const cfgPath = path.join(cfgDir, "bili.json");
    const prevCfg = process.env.BILI_CONFIG_FILE;
    const prevEnv = process.env.BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS;
    try {
        delete process.env.BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS;
        process.env.BILI_CONFIG_FILE = cfgPath;
        writeFileSync(cfgPath, JSON.stringify({ sessions: { gc: { archivedMaxAgeHours: 16 } } }), "utf8");
        assert.equal(archivedGcMaxAgeMs({}), 16 * HOUR_MS);
        assert.equal(gcConfigFromEnv().archivedMaxAgeMs, 16 * HOUR_MS);

        writeFileSync(cfgPath, JSON.stringify({ sessions: { gc: { archivedMaxAgeHours: null } } }), "utf8");
        assert.equal(archivedGcMaxAgeMs({}), null);
        assert.equal(gcConfigFromEnv().archivedMaxAgeMs, null);

        process.env.BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS = "8";
        assert.equal(gcConfigFromEnv().archivedMaxAgeMs, 8 * HOUR_MS);
    } finally {
        if (prevCfg === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = prevCfg;
        if (prevEnv === undefined) delete process.env.BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS;
        else process.env.BILI_SESSION_GC_ARCHIVED_MAX_AGE_HOURS = prevEnv;
        rmSync(cfgDir, { recursive: true, force: true });
    }
});

test("createAntigravityArchivedLookup: parses real pbtxt, enforces fail-closed guards, caches per sweep, and isolates test env", () => {
    const root = makeTempDir("bili-anno-lookup-");
    const annoDir = path.join(root, "annotations");
    mkdirSync(annoDir, { recursive: true });

    const idTrue = "11111111-1111-4111-8111-111111111111";
    const idReal = "22222222-2222-4222-8222-222222222222";
    const idFalse = "33333333-3333-4333-8333-333333333333";
    const idNoField = "44444444-4444-4444-8444-444444444444";
    const idQuotedTitle = "55555555-5555-4555-8555-555555555555";
    const idTruncated = "66666666-6666-4666-8666-666666666666";
    const idOversized = "77777777-7777-4777-8777-777777777777";
    const idBadUtf8 = "88888888-8888-4888-8888-888888888888";
    const idNestedOnly = "99999999-9999-4999-8999-999999999999";
    const idDirEntry = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const idEmpty = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

    try {
        writeAnnotation(annoDir, idTrue, "archived: true\n");
        writeAnnotation(
            annoDir,
            idReal,
            'title:"Comparing Two Tokless Repositories"  archived:true  archival_status_timestamp:{seconds:1797496547 nanos:78000000}',
        );
        writeAnnotation(annoDir, idFalse, 'title:"Active chat"  archived:false');
        writeAnnotation(annoDir, idNoField, 'title:"Untouched chat"');
        writeAnnotation(annoDir, idQuotedTitle, 'title:"Discuss archived:true GC policy"');
        writeAnnotation(annoDir, idTruncated, 'title:"Unterminated string  archived:true');
        writeAnnotation(annoDir, idOversized, `${" ".repeat(64 * 1024 + 64)}archived:true`);
        writeAnnotation(annoDir, idBadUtf8, Buffer.concat([Buffer.from([0xff, 0xfe, 0x80]), Buffer.from(" archived:true")]));
        writeAnnotation(annoDir, idNestedOnly, 'meta:{ archived:true } # archived:true\n');
        mkdirSync(path.join(annoDir, `${idDirEntry}.pbtxt`));
        writeAnnotation(annoDir, idEmpty, "");

        const lookup = createAntigravityArchivedLookup({ annotationsDir: annoDir });
        assert.equal(lookup.isArchived(idTrue), true);
        assert.equal(lookup.isArchived(idReal), true);
        assert.equal(lookup.isArchived(idReal.toUpperCase()), true, "uppercase UUID resolves case-insensitively");
        assert.equal(lookup.isArchived(idFalse), false);
        assert.equal(lookup.isArchived(idNoField), false);
        assert.equal(lookup.isArchived(idQuotedTitle), false, "quoted title mentioning archived:true must not false-match");
        assert.equal(lookup.isArchived(idTruncated), false, "truncated/unterminated pbtxt fails closed");
        assert.equal(lookup.isArchived(idOversized), false, ">64KiB pbtxt fails closed");
        assert.equal(lookup.isArchived(idBadUtf8), false, "invalid UTF-8 pbtxt fails closed");
        assert.equal(lookup.isArchived(idNestedOnly), false, "nested/commented archived:true does not match top-level");
        assert.equal(lookup.isArchived(idDirEntry), false, "directory named <uuid>.pbtxt fails closed");
        assert.equal(lookup.isArchived(idEmpty), false, "empty file fails closed");
        assert.equal(lookup.isArchived("cccccccc-cccc-4ccc-8ccc-cccccccccccc"), false, "missing file returns false");

        // Reject non-UUID session IDs without touching filesystem
        assert.equal(lookup.isArchived(null), false);
        assert.equal(lookup.isArchived(undefined), false);
        assert.equal(lookup.isArchived(""), false);
        assert.equal(lookup.isArchived("../evil"), false);
        assert.equal(lookup.isArchived("..\\evil"), false);
        assert.equal(lookup.isArchived("pfa-1234"), false);
        assert.equal(lookup.isArchived(`${idTrue}.pbtxt`), false);

        // Per-sweep memoization: mutating file on disk after first read keeps cached verdict
        writeAnnotation(annoDir, idTrue, "archived: false\n");
        assert.equal(lookup.isArchived(idTrue), true);
        assert.equal(lookup.isArchived(idTrue.toUpperCase()), true);

        // Fresh lookup observes updated content
        assert.equal(createAntigravityArchivedLookup({ annotationsDir: annoDir }).isArchived(idTrue), false);
        // Restore idTrue for env/disabled checks below
        writeAnnotation(annoDir, idTrue, "archived: true\n");

        // Disabled / missing dir / file-as-dir all return noop
        assert.equal(createAntigravityArchivedLookup({ annotationsDir: annoDir, enabled: false }).isArchived(idTrue), false);
        assert.equal(createAntigravityArchivedLookup({ annotationsDir: path.join(root, "does-not-exist") }).isArchived(idTrue), false);
        const notADir = path.join(root, "not-a-dir");
        writeFileSync(notADir, "file", "utf8");
        assert.equal(createAntigravityArchivedLookup({ annotationsDir: notADir }).isArchived(idTrue), false);

        // Env var override and explicit disable values
        assert.equal(
            createAntigravityArchivedLookup({ env: { NODE_ENV: "test", BILI_ANTIGRAVITY_ANNOTATIONS_DIR: annoDir } }).isArchived(idReal),
            true,
        );
        for (const offVal of ["0", "off", "OFF", "false", "none"]) {
            assert.equal(
                createAntigravityArchivedLookup({ env: { NODE_ENV: "production", BILI_ANTIGRAVITY_ANNOTATIONS_DIR: offVal } }).isArchived(idReal),
                false,
            );
        }
        // explicitDir takes precedence over env disable & NODE_ENV=test
        assert.equal(
            createAntigravityArchivedLookup({ annotationsDir: annoDir, env: { NODE_ENV: "test", BILI_ANTIGRAVITY_ANNOTATIONS_DIR: "off" } }).isArchived(idReal),
            true,
        );

        // Hermetic test isolation: NODE_ENV=test without explicitDir/env never reads host ~/.gemini/antigravity/annotations
        const hostDir = path.join(os.homedir(), ".gemini", "antigravity", "annotations");
        const hermeticLookup = createAntigravityArchivedLookup({ env: { NODE_ENV: "test" } });
        assert.equal(hermeticLookup.isArchived(idReal), false);
        if (existsSync(hostDir)) {
            const entries = readdirSync(hostDir);
            for (const name of entries) {
                if (!name.endsWith(".pbtxt")) continue;
                const candidateId = name.slice(0, -".pbtxt".length);
                let sample = "";
                try {
                    sample = readFileSync(path.join(hostDir, name), "utf8");
                } catch {
                    continue;
                }
                if (/\barchived\s*:\s*true\b/i.test(sample)) {
                    assert.equal(
                        hermeticLookup.isArchived(candidateId),
                        false,
                        "NODE_ENV=test lookup must stay hermetic and never read host annotations",
                    );
                    break;
                }
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("gcSessionFiles (pure SQLite): short-cycle sweeps natively archived sessions while guarding blocks=null, live, and disable flags", async () => {
    const root = makeTempDir("bili-archived-sqlite-gc-");
    const sessDir = path.join(root, "sessions");
    const annoDir = path.join(root, "annotations");
    const imgRoot = path.join(root, "img-restore");
    const textRoot = path.join(root, "text-export");
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(annoDir, { recursive: true });
    mkdirSync(imgRoot, { recursive: true });
    mkdirSync(textRoot, { recursive: true });

    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevSubAge = process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
    process.env.BILI_STORAGE_UNIFIED = "sqlite";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = "off";

    const now = Date.now();
    const t30h = now - 30 * HOUR_MS;
    const t10h = now - 10 * HOUR_MS;

    const idArchUncomp = "10000001-0000-4000-8000-000000000001";
    const idUnarchUncomp = "10000002-0000-4000-8000-000000000002";
    const idNoAnno = "10000003-0000-4000-8000-000000000003";
    const idArchFresh = "10000004-0000-4000-8000-000000000004";
    const idArchBlocks = "10000005-0000-4000-8000-000000000005";
    const idUnarchBlocks = "10000006-0000-4000-8000-000000000006";
    const idArchInFlight = "10000007-0000-4000-8000-000000000007";
    const idArchRecent = "10000008-0000-4000-8000-000000000008";
    const idArchSqliteTomb = "10000009-0000-4000-8000-000000000009";
    const idArchDisabled = "10000010-0000-4000-8000-000000000010";

    const archivedPbtxt = 'title:"Archived Task"  archived:true  archival_status_timestamp:{seconds:1797496547 nanos:78000000}';
    for (const id of [idArchUncomp, idArchFresh, idArchBlocks, idArchInFlight, idArchRecent, idArchSqliteTomb, idArchDisabled]) {
        writeAnnotation(annoDir, id, archivedPbtxt);
    }
    writeAnnotation(annoDir, idUnarchUncomp, 'title:"Still active"  archived:false');

    let store: SessionStore | null = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
    try {
        await store.writeNow(makeSessionFixture(idArchUncomp, t30h, { title: "Archived uncomp", withCcr: true }));
        await store.writeNow(makeSessionFixture(idUnarchUncomp, t30h, { title: "Unarchived uncomp" }));
        await store.writeNow(makeSessionFixture(idNoAnno, t30h, { title: "Missing pbtxt" }));
        await store.writeNow(makeSessionFixture(idArchFresh, t10h, { title: "Archived fresh" }));
        await store.writeNow(makeSessionFixture(idArchBlocks, t30h, { title: "Archived with blocks", withBlock: true }));
        await store.writeNow(makeSessionFixture(idUnarchBlocks, t30h, { title: "Unarchived with blocks", withBlock: true }));
        await store.writeNow(makeSessionFixture(idArchInFlight, t30h, { title: "Archived inFlight" }));
        await store.writeNow(makeSessionFixture(idArchRecent, t30h, { title: "Archived recent lastSeen" }));
        await store.writeNow(makeSessionFixture(idArchSqliteTomb, t30h, { title: "SQLite tombstone" }));
        store.unifiedArchiveSession(idArchSqliteTomb);

        store.closeQuietly();
        store = null;
        const rawDb = new DatabaseSync(path.join(sessDir, "index.db"));
        try {
            const agedIds = [
                idArchUncomp,
                idUnarchUncomp,
                idNoAnno,
                idArchBlocks,
                idUnarchBlocks,
                idArchInFlight,
                idArchRecent,
                idArchSqliteTomb,
            ];
            const stmt = rawDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?");
            for (const id of agedIds) stmt.run(t30h, id);
            stmt.run(t10h, idArchFresh);
        } finally {
            rawDb.close();
        }

        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        const imgDir = path.join(imgRoot, restoreExportDirName(idArchUncomp));
        const textDir = path.join(textRoot, restoreExportDirName(idArchUncomp));
        mkdirSync(imgDir, { recursive: true });
        mkdirSync(textDir, { recursive: true });
        writeFileSync(path.join(imgDir, "a.png"), "png");
        writeFileSync(path.join(textDir, "a.txt"), "txt");

        const inFlightSess = getSession(idArchInFlight);
        inFlightSess.inFlight = 1;
        const recentSess = getSession(idArchRecent);
        recentSess.inFlight = 0;
        recentSess.lastSeen = now;

        // Pass 1: maxAgeDaysWithBlocks = null (dashboard manual safe cleanup contract)
        const res1 = await gcSessionFiles({
            dir: sessDir,
            store,
            now,
            forceEnabled: true,
            maxAgeDays: 4,
            maxAgeDaysWithBlocks: null,
            archivedMaxAgeHours: 24,
            antigravityAnnotationsDir: annoDir,
            imgRoot,
            textRoot,
        });
        assert.equal(res1.unifiedRemoved, 1, `expected only archived uncomp session removed, got ${JSON.stringify(res1)}`);
        assert.equal(store.loadSync(idArchUncomp), null, "30h archived uncompressed session removed");
        assert.equal(existsSync(imgDir), false, "archived session imgDir co-deleted");
        assert.equal(existsSync(textDir), false, "archived session textDir co-deleted");

        assert.ok(store.loadSync(idUnarchUncomp), "30h unarchived session kept (<4d)");
        assert.ok(store.loadSync(idNoAnno), "30h session without pbtxt kept (<4d)");
        assert.ok(store.loadSync(idArchFresh), "10h archived session kept (<24h)");
        assert.ok(store.loadSync(idArchBlocks), "30h archived session WITH blocks strictly kept when maxAgeDaysWithBlocks=null");
        assert.ok(store.loadSync(idUnarchBlocks), "30h unarchived session WITH blocks kept");
        assert.ok(store.loadSync(idArchInFlight), "30h archived inFlight session strictly kept");
        assert.ok(store.loadSync(idArchRecent), "30h archived recent lastSeen session strictly kept");
        assert.equal(store.unifiedIsArchived(idArchSqliteTomb), true, "SQLite archived tombstone preserved");

        // Pass 2: maxAgeDaysWithBlocks = 7 allows archived block-bearing session to sweep at 24h
        const res2 = await gcSessionFiles({
            dir: sessDir,
            store,
            now,
            forceEnabled: true,
            maxAgeDays: 4,
            maxAgeDaysWithBlocks: 7,
            archivedMaxAgeHours: 24,
            antigravityAnnotationsDir: annoDir,
            imgRoot,
            textRoot,
        });
        assert.equal(res2.unifiedRemoved, 1, `expected archived block-bearing session removed, got ${JSON.stringify(res2)}`);
        assert.equal(store.loadSync(idArchBlocks), null, "30h archived block-bearing session removed with maxAgeDaysWithBlocks=7");
        assert.ok(store.loadSync(idUnarchBlocks), "30h unarchived block-bearing session still kept (<7d)");

        // Pass 3: archivedMaxAgeHours = null / 0 disables acceleration and restores normal maxAgeDays
        await store.writeNow(makeSessionFixture(idArchDisabled, t30h, { title: "Archived but disabled" }));
        store.closeQuietly();
        store = null;
        const db2 = new DatabaseSync(path.join(sessDir, "index.db"));
        try {
            db2.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?").run(t30h, idArchDisabled);
        } finally {
            db2.close();
        }
        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });

        const resOffNull = await gcSessionFiles({
            dir: sessDir,
            store,
            now,
            forceEnabled: true,
            maxAgeDays: 4,
            maxAgeDaysWithBlocks: 7,
            archivedMaxAgeHours: null,
            antigravityAnnotationsDir: annoDir,
            imgRoot,
            textRoot,
        });
        assert.equal(resOffNull.unifiedRemoved, 0);
        assert.ok(store.loadSync(idArchDisabled), "30h archived session kept when archivedMaxAgeHours=null");

        const resOffZero = await gcSessionFiles({
            dir: sessDir,
            store,
            now,
            forceEnabled: true,
            maxAgeDays: 4,
            maxAgeDaysWithBlocks: 7,
            archivedMaxAgeHours: 0,
            antigravityAnnotationsDir: annoDir,
            imgRoot,
            textRoot,
        });
        assert.equal(resOffZero.unifiedRemoved, 0);
        assert.ok(store.loadSync(idArchDisabled), "30h archived session kept when archivedMaxAgeHours=0");
    } finally {
        dropSessionForGc(idArchInFlight);
        dropSessionForGc(idArchRecent);
        store?.closeQuietly();
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevWriter === undefined) delete process.env.BILI_STORAGE_JSON_WRITER;
        else process.env.BILI_STORAGE_JSON_WRITER = prevWriter;
        if (prevSubAge === undefined) delete process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
        else process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = prevSubAge;
        rmSync(root, { recursive: true, force: true });
    }
});

test("gcSessionFiles (legacy JSON): short-cycle sweeps natively archived files + companions while guarding blocks=null, live, and disable flags", async () => {
    const root = makeTempDir("bili-archived-json-gc-");
    const sessDir = path.join(root, "sessions");
    const annoDir = path.join(root, "annotations");
    const imgRoot = path.join(root, "img-restore");
    const textRoot = path.join(root, "text-export");
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(annoDir, { recursive: true });
    mkdirSync(imgRoot, { recursive: true });
    mkdirSync(textRoot, { recursive: true });

    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevSubAge = process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
    process.env.BILI_STORAGE_UNIFIED = "legacy";
    process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = "off";

    const now = Date.now();
    const t30h = now - 30 * HOUR_MS;
    const t10h = now - 10 * HOUR_MS;

    const idArchUncomp = "20000001-0000-4000-8000-000000000001";
    const idUnarchUncomp = "20000002-0000-4000-8000-000000000002";
    const idArchFresh = "20000003-0000-4000-8000-000000000003";
    const idArchBlocks = "20000004-0000-4000-8000-000000000004";
    const idArchInFlight = "20000005-0000-4000-8000-000000000005";
    const idArchRecent = "20000006-0000-4000-8000-000000000006";
    const idArchDisabled = "20000007-0000-4000-8000-000000000007";

    const archivedPbtxt = 'title:"Legacy Archived"  archived:true  archival_status_timestamp:{seconds:1797496547 nanos:78000000}';
    for (const id of [idArchUncomp, idArchFresh, idArchBlocks, idArchInFlight, idArchRecent, idArchDisabled]) {
        writeAnnotation(annoDir, id, archivedPbtxt);
    }
    writeAnnotation(annoDir, idUnarchUncomp, 'title:"Legacy Active"  archived:false');

    try {
        const archUncomp = writeLegacyEnvelope(sessDir, idArchUncomp, t30h, { title: "Archived uncomp", withCompanion: true });
        const imgDir = path.join(imgRoot, restoreExportDirName(idArchUncomp));
        const textDir = path.join(textRoot, restoreExportDirName(idArchUncomp));
        mkdirSync(imgDir, { recursive: true });
        mkdirSync(textDir, { recursive: true });
        writeFileSync(path.join(imgDir, "a.png"), "png");
        writeFileSync(path.join(textDir, "a.txt"), "txt");

        const unarchUncomp = writeLegacyEnvelope(sessDir, idUnarchUncomp, t30h, { title: "Unarchived uncomp" });
        const archFresh = writeLegacyEnvelope(sessDir, idArchFresh, t10h, { title: "Archived fresh" });
        const archBlocks = writeLegacyEnvelope(sessDir, idArchBlocks, t30h, {
            title: "Archived with blocks",
            blocks: [{ id: "b1", topic: "folded" }],
        });
        const archInFlight = writeLegacyEnvelope(sessDir, idArchInFlight, t30h, { title: "Archived inFlight" });
        const archRecent = writeLegacyEnvelope(sessDir, idArchRecent, t30h, { title: "Archived recent" });

        const inFlightSess = getSession(idArchInFlight);
        inFlightSess.inFlight = 1;
        const recentSess = getSession(idArchRecent);
        recentSess.inFlight = 0;
        recentSess.lastSeen = now;

        const store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        try {
            // Pass 1: maxAgeDaysWithBlocks = null protects archived block-bearing file
            const res1 = await gcSessionFiles({
                dir: sessDir,
                store,
                now,
                forceEnabled: true,
                maxAgeDays: 4,
                maxAgeDaysWithBlocks: null,
                archivedMaxAgeHours: 24,
                antigravityAnnotationsDir: annoDir,
                imgRoot,
                textRoot,
            });
            assert.equal(res1.removed, 1, `expected 1 archived legacy file removed, got ${JSON.stringify(res1)}`);
            assert.equal(existsSync(archUncomp.file), false, "30h archived legacy file removed");
            assert.equal(existsSync(archUncomp.companion!), false, "archived legacy companion co-deleted");
            assert.equal(existsSync(imgDir), false, "archived legacy imgDir co-deleted");
            assert.equal(existsSync(textDir), false, "archived legacy textDir co-deleted");

            assert.equal(existsSync(unarchUncomp.file), true, "30h unarchived legacy file kept");
            assert.equal(existsSync(archFresh.file), true, "10h archived legacy file kept");
            assert.equal(existsSync(archBlocks.file), true, "30h archived legacy block file kept when maxAgeDaysWithBlocks=null");
            assert.equal(existsSync(archInFlight.file), true, "30h archived inFlight legacy file kept");
            assert.equal(existsSync(archRecent.file), true, "30h archived recent lastSeen legacy file kept");

            // Pass 2: maxAgeDaysWithBlocks = 7 sweeps archived block-bearing file at 24h
            const res2 = await gcSessionFiles({
                dir: sessDir,
                store,
                now,
                forceEnabled: true,
                maxAgeDays: 4,
                maxAgeDaysWithBlocks: 7,
                archivedMaxAgeHours: 24,
                antigravityAnnotationsDir: annoDir,
                imgRoot,
                textRoot,
            });
            assert.equal(res2.removed, 1, `expected archived legacy block file removed, got ${JSON.stringify(res2)}`);
            assert.equal(existsSync(archBlocks.file), false, "30h archived legacy block file removed with maxAgeDaysWithBlocks=7");

            // Pass 3: archivedMaxAgeHours = null / 0 disables short-cycle sweep
            const archDisabled = writeLegacyEnvelope(sessDir, idArchDisabled, t30h, { title: "Archived disabled" });
            const resOffNull = await gcSessionFiles({
                dir: sessDir,
                store,
                now,
                forceEnabled: true,
                maxAgeDays: 4,
                maxAgeDaysWithBlocks: 7,
                archivedMaxAgeHours: null,
                antigravityAnnotationsDir: annoDir,
                imgRoot,
                textRoot,
            });
            assert.equal(resOffNull.removed, 0);
            assert.equal(existsSync(archDisabled.file), true, "30h archived legacy file kept when archivedMaxAgeHours=null");

            const resOffZero = await gcSessionFiles({
                dir: sessDir,
                store,
                now,
                forceEnabled: true,
                maxAgeDays: 4,
                maxAgeDaysWithBlocks: 7,
                archivedMaxAgeHours: 0,
                antigravityAnnotationsDir: annoDir,
                imgRoot,
                textRoot,
            });
            assert.equal(resOffZero.removed, 0);
            assert.equal(existsSync(archDisabled.file), true, "30h archived legacy file kept when archivedMaxAgeHours=0");
        } finally {
            store.closeQuietly();
        }
    } finally {
        dropSessionForGc(idArchInFlight);
        dropSessionForGc(idArchRecent);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevSubAge === undefined) delete process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
        else process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = prevSubAge;
        rmSync(root, { recursive: true, force: true });
    }
});
