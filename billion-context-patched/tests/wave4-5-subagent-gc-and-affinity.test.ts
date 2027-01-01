import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.NODE_ENV = "test";

import { assignRefs, createInitialState, emptyRefMap, type CoreMessage } from "acp-kernel";
import { clampSubagentGcMaxAgeHours, subagentGcMaxAgeMs } from "../src/knobs/storage-diag.ts";
import {
    SUBAGENT_PROMPT_PREFIX,
    detectAntigravitySubagentRequest,
    isEphemeralSubagentSession,
} from "../src/session-title.ts";
import { gcConfigFromEnv, gcSessionFiles } from "../src/session-gc.ts";
import { SessionStore } from "../src/persist.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { planIngest } from "../src/storage/ingest.ts";
import { dropSessionForGc, getSession, type Session } from "../src/session.ts";
import {
    PrefixAffinityResolver,
    isColdStartFirstTurn,
    prefixAffinity,
} from "../src/prefix-affinity.ts";
import { bindRequestSession, prepareSessionAndHandleSideLane } from "../src/server/handle-session.ts";
import { restoreExportDirName } from "../src/image-restore.ts";
import { loadOptions } from "../src/config.ts";
import type { InboundRequest } from "../src/server/handle-inbound.ts";

type RequestEnv = Parameters<typeof bindRequestSession>[4];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeTempDir(prefix: string): string {
    return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeSessionFixture(
    id: string,
    updatedAt: number,
    opts?: {
        title?: string;
        parentSessionId?: string;
        metadata?: Record<string, unknown>;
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
            summary: "folded subagent summary",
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
    const metadata: Record<string, unknown> = { rawInputTokens: 400, ...(opts?.metadata ?? {}) };
    if (opts?.parentSessionId && metadata.derivedFromSessionId === undefined) {
        metadata.derivedFromSessionId = opts.parentSessionId;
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
        metadata,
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
        metadata?: Record<string, unknown>;
        blocks?: unknown[];
        blockContents?: Record<string, unknown>;
        lastMessages?: unknown[];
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
            metadata: { rawInputTokens: 500, ...(opts?.metadata ?? {}) },
            state: { blocks: opts?.blocks ?? [], nextBlockId: (opts?.blocks?.length ?? 0) + 1 },
            blockContents: opts?.blockContents,
            ...(opts?.lastMessages ? { lastMessages: opts.lastMessages } : {}),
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
                byHash: { [`h-${id}`]: "subagent tool output payload" },
                byRef: {},
            }),
            "utf8",
        );
        utimesSync(companion, mtime, mtime);
    }
    return { file, companion };
}

test("Wave 4.5 knobs: BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS resolves, clamps, and disables safely", () => {
    assert.equal(clampSubagentGcMaxAgeHours(0.2), 1);
    assert.equal(clampSubagentGcMaxAgeHours(99999), 720);
    assert.equal(subagentGcMaxAgeMs({}, undefined), 18 * HOUR_MS);
    assert.equal(subagentGcMaxAgeMs({}, 14), 14 * HOUR_MS);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "12" }, 24), 12 * HOUR_MS);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "24" }, undefined), 24 * HOUR_MS);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "0.2" }, undefined), 1 * HOUR_MS);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "99999" }, undefined), 720 * HOUR_MS);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "0" }, 12), null);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "-5" }, 12), null);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "off" }, 12), null);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "false" }, 12), null);
    assert.equal(subagentGcMaxAgeMs({ BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS: "garbage" }, 12), 18 * HOUR_MS);
    assert.equal(subagentGcMaxAgeMs({}, null), null);
    assert.equal(subagentGcMaxAgeMs({}, 0), null);
    assert.equal(subagentGcMaxAgeMs({}, 0.25), 1 * HOUR_MS);

    const prev = process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
    try {
        process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = "16";
        assert.equal(gcConfigFromEnv().subagentMaxAgeMs, 16 * HOUR_MS);
    } finally {
        if (prev === undefined) delete process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
        else process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = prev;
    }
});

test("Wave 4.5 detection: identifies Antigravity subagent and /swarm dispatches while protecting parents and forks", () => {
    const parentUuid = "22ab8c8e-090e-4d56-9ed8-7e58f1c6a39e";
    const childUuid = "fb1f8af2-f8e9-4925-b52a-7a36d7d2cd18";

    const swarmNotice =
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n" +
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T18:31:56Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #4\n</SYSTEM_MESSAGE>";
    const swarmAssign =
        "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n" +
        `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T18:31:56Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #4 for @subagent-gc): audit gc\n</SYSTEM_MESSAGE>`;
    // Generic sender=system board notice alone WITHOUT <swarm_worker> / assignment must NOT classify as subagent.
    assert.equal(
        detectAntigravitySubagentRequest({ contents: [{ role: "user", parts: [{ text: swarmNotice }] }] }, childUuid),
        null,
    );
    // Turn 1 with leading sender=system [Message] notice ahead of <USER_REQUEST> must NEVER classify as subagent.
    const systemNoticeThenUserReq = {
        contents: [{
            role: "user",
            parts: [
                { text: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T18:31:56Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Task finished\n</SYSTEM_MESSAGE>" },
                { text: "<USER_REQUEST>\nRefactor auth\n</USER_REQUEST>" },
            ],
        }],
    };
    assert.equal(detectAntigravitySubagentRequest(systemNoticeThenUserReq, parentUuid), null);
    // Coordinator / parent session whose Turn 2 receives [swarm] new board message #8 must NOT classify as subagent.
    const coordTurn2Req = {
        contents: [
            { role: "user", parts: [{ text: "<USER_REQUEST>\n/swarm launch workers\n</USER_REQUEST>" }] },
            { role: "model", parts: [{ text: "Spawned workers." }] },
            { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T18:35:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #8\n</SYSTEM_MESSAGE>" }] },
        ],
    };
    assert.equal(detectAntigravitySubagentRequest(coordTurn2Req, parentUuid), null);

    const swarmReq = {
        systemInstruction: { parts: [{ text: "<swarm_worker>\nYou are subagent-gc, one agent in a swarm." }] },
        contents: [{ role: "user", parts: [{ text: swarmNotice }, { text: swarmAssign }] }],
    };
    assert.deepEqual(detectAntigravitySubagentRequest(swarmReq, childUuid), {
        kind: "swarm",
        parentSessionId: parentUuid,
    });

    const subagentReq = {
        contents: [{
            role: "user",
            parts: [{
                text: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T09:37:23Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Review PR #5 read-only\n</SYSTEM_MESSAGE>`,
            }],
        }],
    };
    assert.deepEqual(detectAntigravitySubagentRequest(subagentReq, childUuid), {
        kind: "antigravity",
        parentSessionId: parentUuid,
    });
    // Self-sender without <swarm_worker> / swarm assignment is not a parent-spawned subagent.
    assert.equal(detectAntigravitySubagentRequest(subagentReq, parentUuid), null);

    const prefixSubReq = {
        contents: [{ role: "user", parts: [{ text: `${SUBAGENT_PROMPT_PREFIX} Check tests.` }] }],
    };
    assert.deepEqual(detectAntigravitySubagentRequest(prefixSubReq, childUuid), { kind: "subagent" });

    // Parent session starts with <USER_REQUEST> (after a SessionStart hook) and later receives a
    // subagent report <SYSTEM_MESSAGE>[Message] — must NEVER be misclassified as a subagent.
    const parentReq = {
        contents: [
            { role: "user", parts: [{ text: "<SYSTEM_MESSAGE>\nSessionStart hook additional context: ok\n</SYSTEM_MESSAGE>" }] },
            { role: "user", parts: [{ text: "<USER_REQUEST>\nImplement Wave 4.5\n</USER_REQUEST>" }] },
            { role: "model", parts: [{ text: "Spawning subagent." }] },
            { role: "user", parts: [{ text: swarmAssign }] },
        ],
    };
    assert.equal(detectAntigravitySubagentRequest(parentReq, parentUuid), null);

    // Session classification matrix
    assert.equal(isEphemeralSubagentSession({ sessionId: "s1", metadata: { antigravitySubagent: true } }), true);
    assert.equal(isEphemeralSubagentSession({ sessionId: "s2", title: "[swarm] new board message #4" }), true);
    assert.equal(isEphemeralSubagentSession({ sessionId: "s3", metadata: { parentSessionId: parentUuid } }), true);
    // Bare derivedFromSessionId / derivedFrom (user resume lineage without derivedBlocksAdopted) MUST stay false!
    assert.equal(isEphemeralSubagentSession({ sessionId: "resumed-uncomp", metadata: { derivedFromSessionId: parentUuid, derivedFrom: parentUuid } }), false);
    assert.equal(
        isEphemeralSubagentSession({
            sessionId: "fork1",
            metadata: { derivedFromSessionId: parentUuid, derivedBlocksAdopted: true, parentSessionId: parentUuid },
        }),
        false,
    );
    assert.equal(
        isEphemeralSubagentSession({
            sessionId: "fork2",
            metadata: {
                derivedFromSessionId: parentUuid,
                anonymousPrefixAffinity: { lineage: { reason: "forked", parents: [parentUuid] } },
            },
        }),
        false,
    );
    assert.equal(
        isEphemeralSubagentSession({
            sessionId: parentUuid,
            metadata: { parentSessionId: parentUuid },
        }),
        false,
    );
    assert.equal(isEphemeralSubagentSession({ sessionId: parentUuid, lastMessages: parentReq.contents }), false);
    assert.equal(isEphemeralSubagentSession({ sessionId: parentUuid, lastMessages: systemNoticeThenUserReq.contents }), false);
    assert.equal(isEphemeralSubagentSession({ sessionId: parentUuid, lastMessages: coordTurn2Req.contents }), false);
    assert.equal(isEphemeralSubagentSession({ sessionId: childUuid, lastMessages: subagentReq.contents }), true);
});

test("Manual safe GC coalesces without deleting legacy subagent blocks or orphan contents", async () => {
    const dir = makeTempDir("bili-safe-subagent-gc-");
    const now = Date.now();
    const old = now - 20 * HOUR_MS;
    const metadata = { antigravitySubagent: true };
    const store = new SessionStore({ dir, debounceMs: 0, enabled: true });
    try {
        const folded = writeLegacyEnvelope(dir, "safe-folded", old, { metadata, blocks: [{ active: false }], withCompanion: true });
        const orphan = writeLegacyEnvelope(dir, "safe-orphan", old, {
            metadata, blockContents: { b1: { one: null, full: { text: "retained", count: 1 } } },
        });
        const plain = writeLegacyEnvelope(dir, "safe-plain", old, { metadata });
        const opts = { dir, store, now, forceEnabled: true, subagentMaxAgeHours: 18, maxAgeDaysWithBlocks: null };
        const [a, b] = await Promise.all([gcSessionFiles(opts), gcSessionFiles(opts)]);
        assert.equal(a, b);
        assert.equal(a.removed, 1);
        assert.equal(existsSync(plain.file), false);
        assert.ok(existsSync(folded.file) && existsSync(folded.companion!));
        assert.ok(existsSync(orphan.file));
    } finally {
        store.closeQuietly();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Wave 4.5 legacy JSON GC: sweeps 20h subagents + companions/exports while keeping parents, fresh, live, pending, and forked", async () => {
    const root = makeTempDir("bili-w45-json-gc-");
    const sessDir = path.join(root, "sessions");
    const imgRoot = path.join(root, "img-restore");
    const textRoot = path.join(root, "text-export");
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(imgRoot, { recursive: true });
    mkdirSync(textRoot, { recursive: true });

    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevSubAge = process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
    process.env.BILI_STORAGE_UNIFIED = "legacy";
    process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = "18";

    const now = Date.now();
    const t20h = now - 20 * HOUR_MS;
    const t10h = now - 10 * HOUR_MS;
    const liveId = "w45-json-sub-live";

    try {
        const subParent = writeLegacyEnvelope(sessDir, "w45-json-sub-parent", t20h, {
            metadata: { parentSessionId: "w45-json-parent" },
            withCompanion: true,
        });
        const subImgDir = path.join(imgRoot, restoreExportDirName("w45-json-sub-parent"));
        const subTextDir = path.join(textRoot, restoreExportDirName("w45-json-sub-parent"));
        mkdirSync(subImgDir, { recursive: true });
        mkdirSync(subTextDir, { recursive: true });
        writeFileSync(path.join(subImgDir, "a.png"), "png");
        writeFileSync(path.join(subTextDir, "a.txt"), "txt");

        const subTask = writeLegacyEnvelope(sessDir, "w45-json-sub-task", t20h, {
            title: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T00:00:00Z sender=22ab8c8e-090e-4d56-9ed8-7e58f1c6a39e priority=MESSAGE_PRIORITY_HIGH content=Run read-only review\n</SYSTEM_MESSAGE>",
            blocks: [{ id: "b1", topic: "folded" }],
        });
        const subFresh = writeLegacyEnvelope(sessDir, "w45-json-sub-fresh", t10h, {
            metadata: { antigravitySubagent: true },
        });
        const parent = writeLegacyEnvelope(sessDir, "w45-json-parent", t20h, { title: "Main user task" });
        const resumedUser = writeLegacyEnvelope(sessDir, "w45-json-resumed", t20h, {
            title: "Resumed normal user session",
            metadata: { derivedFrom: "w45-json-parent", derivedFromSessionId: "w45-json-parent" },
        });
        const forkAdopted = writeLegacyEnvelope(sessDir, "w45-json-fork", t20h, {
            metadata: { derivedFromSessionId: "w45-json-parent", derivedBlocksAdopted: true },
            blocks: [{ id: "b1", topic: "inherited" }],
        });
        const subLive = writeLegacyEnvelope(sessDir, liveId, t20h, { metadata: { antigravitySubagent: true } });
        const subPending = writeLegacyEnvelope(sessDir, "w45-json-sub-pending", t20h, { metadata: { antigravitySubagent: true } });

        const liveSess = getSession(liveId);
        liveSess.inFlight = 1;

        const store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        try {
            const origHasPending = store.hasPending.bind(store);
            store.hasPending = (id: string) => id === "w45-json-sub-pending" || origHasPending(id);
            const res = await gcSessionFiles({ dir: sessDir, store, now, forceEnabled: true, maxAgeDays: 7, imgRoot, textRoot });

            assert.equal(res.removed, 2, `expected 2 expired subagents removed, got ${JSON.stringify(res)}`);
            assert.equal(existsSync(subParent.file), false, "20h subagent with parentSessionId removed");
            assert.equal(existsSync(subParent.companion!), false, "subagent companion content-store co-deleted");
            assert.equal(existsSync(subImgDir), false, "subagent image spill dir co-deleted");
            assert.equal(existsSync(subTextDir), false, "subagent text export dir co-deleted");
            assert.equal(existsSync(subTask.file), false, "20h subagent with verified dispatch title removed");

            assert.equal(existsSync(subFresh.file), true, "10h fresh subagent kept (<18h)");
            assert.equal(existsSync(parent.file), true, "20h non-subagent parent kept (<7d)");
            assert.equal(existsSync(resumedUser.file), true, "20h resumed normal user session (derivedFromSessionId, derivedBlocksAdopted unset) kept");
            assert.equal(existsSync(forkAdopted.file), true, "20h fork-adopted user session kept");
            assert.equal(existsSync(subLive.file), true, "20h inFlight live subagent kept");
            assert.equal(existsSync(subPending.file), true, "20h pending-save subagent kept");

            const subDisabled = writeLegacyEnvelope(sessDir, "w45-json-sub-disabled", t20h, { metadata: { antigravitySubagent: true } });
            const resOff = await gcSessionFiles({ dir: sessDir, store, now, forceEnabled: true, maxAgeDays: 7, subagentMaxAgeHours: 0, imgRoot, textRoot });
            assert.equal(resOff.removed, 0);
            assert.equal(existsSync(subDisabled.file), true, "20h subagent kept when subagentMaxAgeHours=0");
        } finally {
            store.closeQuietly();
        }
    } finally {
        dropSessionForGc(liveId);
        if (prevUnified === undefined) delete process.env.BILI_STORAGE_UNIFIED;
        else process.env.BILI_STORAGE_UNIFIED = prevUnified;
        if (prevSubAge === undefined) delete process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
        else process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = prevSubAge;
        rmSync(root, { recursive: true, force: true });
    }
});

test("Wave 4.5 unified SQLite GC: sweeps 20h subagents + CAS/exports while preserving parents, live, and archived tombstones", async () => {
    const root = makeTempDir("bili-w45-sqlite-gc-");
    const sessDir = path.join(root, "sessions");
    const imgRoot = path.join(root, "img-restore");
    const textRoot = path.join(root, "text-export");
    mkdirSync(sessDir, { recursive: true });
    mkdirSync(imgRoot, { recursive: true });
    mkdirSync(textRoot, { recursive: true });

    const prevUnified = process.env.BILI_STORAGE_UNIFIED;
    const prevWriter = process.env.BILI_STORAGE_JSON_WRITER;
    const prevSubAge = process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
    process.env.BILI_STORAGE_UNIFIED = "sqlite";
    process.env.BILI_STORAGE_JSON_WRITER = "off";
    process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = "18";

    const now = Date.now();
    const t20h = now - 20 * HOUR_MS;
    const t10h = now - 10 * HOUR_MS;
    const liveId = "w45-sql-sub-live";

    let store: SessionStore | null = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
    try {
        await store.writeNow(makeSessionFixture("w45-sql-parent", t20h, { title: "Main parent session" }));
        // Resumed normal user session (#1486): derivedFromSessionId + sessions.parent_session_id set, derivedBlocksAdopted unset.
        await store.writeNow(makeSessionFixture("w45-sql-resumed-user", t20h, {
            title: "Resumed user conversation",
            parentSessionId: "w45-sql-parent",
            metadata: { derivedFrom: "w45-sql-parent", derivedFromSessionId: "w45-sql-parent" },
        }));
        await store.writeNow(makeSessionFixture("w45-sql-sub-parentmeta", t20h, {
            metadata: { parentSessionId: "w45-sql-parent" },
            withCcr: true,
        }));
        await store.writeNow(makeSessionFixture("w45-sql-sub-swarm", t20h, {
            metadata: { antigravitySubagent: true, subagentKind: "swarm", parentSessionId: "w45-sql-parent" },
            withBlock: true,
        }));
        await store.writeNow(makeSessionFixture("w45-sql-sub-title", t20h, { title: "[swarm] new board message #9" }));
        await store.writeNow(makeSessionFixture("w45-sql-sub-fresh", t10h, { metadata: { antigravitySubagent: true } }));
        await store.writeNow(makeSessionFixture(liveId, t20h, { metadata: { antigravitySubagent: true } }));
        await store.writeNow(makeSessionFixture("w45-sql-sub-archived", t20h, { metadata: { antigravitySubagent: true } }));
        store.unifiedArchiveSession("w45-sql-sub-archived");

        store.closeQuietly();
        store = null;
        const rawDb = new DatabaseSync(path.join(sessDir, "index.db"));
        try {
            rawDb.prepare(
                "UPDATE sessions SET updated_at = ? WHERE session_id IN ('w45-sql-parent','w45-sql-resumed-user','w45-sql-sub-parentmeta','w45-sql-sub-swarm','w45-sql-sub-title','w45-sql-sub-live','w45-sql-sub-archived')",
            ).run(t20h);
            rawDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = 'w45-sql-sub-fresh'").run(t10h);
            rawDb.prepare("UPDATE sessions SET parent_session_id = 'w45-sql-parent' WHERE session_id = 'w45-sql-resumed-user'").run();
        } finally {
            rawDb.close();
        }

        store = new SessionStore({ dir: sessDir, debounceMs: 0, enabled: true });
        const subImgDir = path.join(imgRoot, restoreExportDirName("w45-sql-sub-parentmeta"));
        const subTextDir = path.join(textRoot, restoreExportDirName("w45-sql-sub-parentmeta"));
        mkdirSync(subImgDir, { recursive: true });
        mkdirSync(subTextDir, { recursive: true });
        writeFileSync(path.join(subImgDir, "b.png"), "png");
        writeFileSync(path.join(subTextDir, "b.txt"), "txt");

        const liveSess = getSession(liveId);
        liveSess.inFlight = 1;

        const res = await gcSessionFiles({
            dir: sessDir,
            store,
            now,
            forceEnabled: true,
            maxAgeDays: 7,
            imgRoot,
            textRoot,
        });

        assert.equal(res.unifiedRemoved, 3, `expected 3 expired SQLite subagents removed, got ${JSON.stringify(res)}`);
        assert.equal(store.loadSync("w45-sql-sub-parentmeta"), null);
        assert.equal(store.loadSync("w45-sql-sub-swarm"), null);
        assert.equal(store.loadSync("w45-sql-sub-title"), null);
        assert.equal(existsSync(subImgDir), false, "SQLite subagent imgDir co-deleted");
        assert.equal(existsSync(subTextDir), false, "SQLite subagent textDir co-deleted");

        assert.ok(store.loadSync("w45-sql-parent"), "20h non-subagent parent session kept");
        assert.ok(store.loadSync("w45-sql-resumed-user"), "20h resumed normal user session (derivedFromSessionId + parent_session_id, derivedBlocksAdopted unset) MUST be kept");
        assert.ok(store.loadSync("w45-sql-sub-fresh"), "10h fresh subagent kept");
        assert.ok(store.loadSync(liveId), "20h inFlight live subagent kept");
        assert.equal(store.unifiedIsArchived("w45-sql-sub-archived"), true, "archived subagent tombstone strictly preserved");

        // Verify exclusive CCR content row for deleted subagent was reclaimed from SQLite content table.
        store.closeQuietly();
        store = null;
        const checkDb = new DatabaseSync(path.join(sessDir, "index.db"), { readOnly: true });
        try {
            const ccrLeft = (checkDb.prepare("SELECT COUNT(*) AS n FROM ccr_entries WHERE session_id = 'w45-sql-sub-parentmeta'").get() as { n: number }).n;
            assert.equal(ccrLeft, 0, "deleted subagent CCR entries removed");
        } finally {
            checkDb.close();
        }
    } finally {
        dropSessionForGc(liveId);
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

test("Wave 4.5 store-gc: gcPlan and gc apply subagent short-cycle TTL with parity while protecting parents, excluded live, and archiveAfterDays=0", () => {
    const dir = makeTempDir("bili-w45-store-gc-");
    const dbPath = path.join(dir, "index.db");
    const archiveDir = path.join(dir, "archive");
    const prevSubAge = process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
    process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = "18";

    const u = UnifiedStore.open(dbPath);
    try {
        const now = Date.now();
        const t20h = now - 20 * HOUR_MS;
        const t10h = now - 10 * HOUR_MS;
        const mk = (id: string, updatedAt: number, extra?: { parentSessionId?: string | null; title?: string | null; metadata?: Record<string, unknown> }) => {
            const s = makeSessionFixture(id, updatedAt, {
                title: extra?.title ?? undefined,
                parentSessionId: extra?.parentSessionId ?? undefined,
                metadata: extra?.metadata,
            });
            u.ingestSession(planIngest(s as unknown as Parameters<typeof planIngest>[0]));
            const rawDb = (u as unknown as { db: DatabaseSync }).db;
            rawDb.prepare("UPDATE sessions SET updated_at = ? WHERE session_id = ?").run(updatedAt, id);
            if (extra?.parentSessionId) {
                rawDb.prepare("UPDATE sessions SET parent_session_id = ? WHERE session_id = ?").run(extra.parentSessionId, id);
            }
        };

        mk("s-parent", t20h, { title: "User main session" });
        // Resumed normal user session (#1486): derivedFromSessionId + parent_session_id, derivedBlocksAdopted unset -> MUST stay active!
        mk("s-resumed-user", t20h, {
            title: "Resumed user chat",
            parentSessionId: "s-parent",
            metadata: { derivedFrom: "s-parent", derivedFromSessionId: "s-parent" },
        });
        mk("s-sub-parent", t20h, { metadata: { parentSessionId: "s-parent" } });
        mk("s-sub-ag", t20h, {
            title: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T00:00:00Z sender=22ab8c8e-090e-4d56-9ed8-7e58f1c6a39e priority=MESSAGE_PRIORITY_HIGH content=Audit module\n</SYSTEM_MESSAGE>",
        });
        mk("s-sub-excluded", t20h, { metadata: { parentSessionId: "s-parent" } });
        mk("s-sub-corrupt-meta", t20h, { metadata: { parentSessionId: "s-parent" } });
        (u as unknown as { db: DatabaseSync }).db
            .prepare("UPDATE sessions SET metadata_json = '{corrupt' WHERE session_id = 's-sub-corrupt-meta'")
            .run();
        mk("s-sub-fresh", t10h, { metadata: { parentSessionId: "s-parent" } });
        mk("s-old-normal", now - 400 * DAY_MS, { title: "Very old session" });

        assert.equal(u.gcPlan(0, now).candidates.length, 0);
        assert.equal(u.gc({ archiveAfterDays: 0, archiveDir, now }).archived, 0);

        const plan = u.gcPlan(365, now);
        const plannedIds = plan.candidates.map((c) => c.sessionId).sort();
        assert.deepEqual(plannedIds, ["s-old-normal", "s-sub-ag", "s-sub-excluded", "s-sub-parent"]);

        const res = u.gc({
            archiveAfterDays: 365,
            archiveDir,
            now,
            excludeSessionIds: new Set(["s-sub-excluded"]),
        });
        assert.equal(res.archived, 3);
        const rawDb = (u as unknown as { db: DatabaseSync }).db;
        const statusOf = (id: string) => (rawDb.prepare("SELECT status FROM sessions WHERE session_id = ?").get(id) as { status: string }).status;
        assert.equal(statusOf("s-parent"), "active", "20h parent stays active");
        assert.equal(statusOf("s-resumed-user"), "active", "20h resumed normal user session stays active");
        assert.equal(statusOf("s-sub-fresh"), "active", "10h fresh subagent stays active");
        assert.equal(statusOf("s-sub-excluded"), "active", "excluded live subagent stays active");
        assert.equal(statusOf("s-sub-corrupt-meta"), "active", "corrupt metadata row skipped conservatively under short-cycle TTL");
        assert.equal(statusOf("s-sub-parent"), "archived");
        assert.equal(statusOf("s-sub-ag"), "archived");
        assert.equal(statusOf("s-old-normal"), "archived");
    } finally {
        u.close();
        if (prevSubAge === undefined) delete process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS;
        else process.env.BILI_SESSION_GC_SUBAGENT_MAX_AGE_HOURS = prevSubAge;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Wave 4.5 prefixAffinity: <=2 message cold-start skips full trackedChains scan while preserving shallow continuations and >2 adoption", () => {
    assert.equal(isColdStartFirstTurn([{ role: "user", content: "hi" }]), true);
    assert.equal(isColdStartFirstTurn([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }]), true);
    assert.equal(isColdStartFirstTurn([
        { role: "user", parts: [{ text: "part 1" }, { text: "part 2" }, { text: "part 3" }] },
    ]), true, "multi-text-part first turn is still cold-start");
    assert.equal(isColdStartFirstTurn([
        { role: "user", content: [{ type: "tool_result", content: "1" }, { type: "tool_result", content: "2" }, { type: "tool_result", content: "3" }] },
    ]), false, "packed multi-tool_result array can expand >2 neutral turns");

    const r = new PrefixAffinityResolver();
    const mkConvo = (prefix: string, len: number) =>
        Array.from({ length: len }, (_, i) => ({
            role: i % 2 === 0 ? "user" : "assistant",
            content: `${prefix} turn number ${i} with distinct payload words`,
        }));

    for (let i = 0; i < 250; i++) {
        const msgs = mkConvo(`deep-hist-${i}`, 12);
        const fp = r.chainFingerprint(msgs)!;
        r.note(`hist-${i}`, fp.depth, fp.tailHash, fp.itemHashes, i % 2 === 0);
    }

    const trackedMap = (r as unknown as { trackedChains: Map<string, unknown> }).trackedChains;
    let fullScans = 0;
    const origValues = trackedMap.values.bind(trackedMap);
    const origIter = trackedMap[Symbol.iterator].bind(trackedMap);
    trackedMap.values = (() => { fullScans++; return origValues(); }) as typeof trackedMap.values;
    trackedMap[Symbol.iterator] = (() => { fullScans++; return origIter(); }) as Map<string, unknown>[typeof Symbol.iterator];

    const cold1 = r.resolve([{ role: "user", content: "newly spawned subagent cold task" }])!;
    assert.equal(cold1.via, "new");
    assert.equal(cold1.matchedDepth, 0);
    const cold2 = r.resolve([
        { role: "user", content: "another fresh subagent turn" },
        { role: "assistant", content: "acknowledged" },
    ])!;
    assert.equal(cold2.via, "new");
    assert.equal(r.findResumeParent([{ role: "user", content: "subagent task" }], "sub-1"), null);
    assert.deepEqual(r.diagnoseResumeMiss([{ role: "user", content: "subagent task" }], "sub-1"), { eligible: 0 });
    assert.equal(fullScans, 0, "cold-start <=2-message turns must NEVER iterate full trackedChains");

    // Shallow 1-msg -> 2-msg anonymous continuation STILL matches in O(1) via shallowAnonIndex.
    const shallow1 = r.resolve([{ role: "user", content: "anonymous opener for shallow continuation" }])!;
    r.note(shallow1.sessionId, shallow1.incomingDepth, shallow1.tailHash, shallow1.itemHashes);
    fullScans = 0;
    const shallow2 = r.resolve([
        { role: "user", content: "anonymous opener for shallow continuation" },
        { role: "user", content: "second turn continuation" },
    ])!;
    assert.equal(shallow2.sessionId, shallow1.sessionId, "1->2 anonymous continuation keeps sessionId");
    assert.equal(shallow2.via, "prefix");
    assert.equal(shallow2.matchedDepth, 1);
    assert.equal(fullScans, 0, "shallow 1->2 continuation resolves in O(1) without scanning deep chains");

    // >2 messages still run full prefix match, fork lineage, and resume-parent matching.
    const deep5 = mkConvo("deep-hist-1", 12);
    const resumedAnon = r.resolve([...deep5, { role: "user", content: "follow-up on deep chain" }])!;
    assert.equal(resumedAnon.sessionId, "hist-1");
    assert.equal(resumedAnon.via, "prefix");
    assert.equal(resumedAnon.matchedDepth, 12);

    const forkedAnon = r.resolve([
        ...deep5.slice(0, 4),
        { role: "user", content: "divergent forked prompt" },
    ])!;
    assert.equal(forkedAnon.via, "new");
    assert.equal(forkedAnon.lineage?.reason, "forked");
    assert.ok(forkedAnon.lineage?.parents.includes("hist-1"));

    const deepId = mkConvo("deep-hist-0", 12);
    const resumeHit = r.findResumeParent([...deepId, { role: "user", content: "resumed turn" }], "child-resumed");
    assert.deepEqual(resumeHit, { sessionId: "hist-0", sharedDepth: 12 });
});

test("Wave 4.5 handle-session: skips prefixAffinity scan on <=2-msg identified subagents, stamps metadata, and preserves >2 tracking + resume adoption", async () => {
    const parentId = "11111111-1111-4111-8111-111111111111";
    const subId = "22222222-2222-4222-8222-222222222222";
    const resumedId = "33333333-3333-4333-8333-333333333333";

    const parentTranscript = Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "model",
        parts: [{ text: `parent conversation message ${i} with enough substance` }],
    }));

    const parentSess = getSession(parentId);
    const parentFp = prefixAffinity.chainFingerprint(parentTranscript)!;
    prefixAffinity.note(parentId, parentFp.depth, parentFp.tailHash, parentFp.itemHashes, true);

    const makeReq = (headers: Record<string, string> = {}) =>
        ({ headers, url: "/v1internal:streamGenerateContent" }) as unknown as http.IncomingMessage;
    const makeRes = () => ({ headersSent: false, writableEnded: false, destroyed: false }) as unknown as http.ServerResponse;
    const baseOpts = loadOptions({});
    const env = {
        opts: { ...baseOpts, upstream: "https://daily-cloudcode-pa.googleapis.com", sessionHeader: "x-session-id", routes: [], resumeInheritance: true },
        config: { modelContextLimit: 512000 },
        log: () => {},
        core: {},
        instanceId: "test-inst",
        sessionHooks: {},
        adminCtx: {},
    } as unknown as RequestEnv;
    const makeInbound = (v1ConvId: string, parsed: Record<string, unknown>): InboundRequest => ({
        bodyBuffer: Buffer.from(JSON.stringify(parsed)), parsed, urlPath: "/v1internal:streamGenerateContent",
        responsesCompact: false, route: undefined, upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
        providerDestUrl: "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent", protocol: "google",
        googleModel: "gemini-4-pro", vertexModel: undefined, reqT0: Date.now(), bodyDoneT0: Date.now(), tunnelDnsMs: 0,
        inboundBytes: 200, hopMarker: undefined, countTokens: false, v1Meta: { model: "gemini-4-pro", requestType: "agent" },
        v1Model: "gemini-4-pro", v1ConvId, bodyMayCarryImages: false,
        inboundMsgs: Array.isArray(parsed.contents) ? parsed.contents.length : 0,
        requestModel: "gemini-4-pro", throttleModel: "gemini-4-pro",
    });

    const origFindResume = prefixAffinity.findResumeParent.bind(prefixAffinity);
    const origDiagMiss = prefixAffinity.diagnoseResumeMiss.bind(prefixAffinity);
    let resumeScanCalls = 0;
    prefixAffinity.findResumeParent = ((...args: Parameters<typeof origFindResume>) => {
        resumeScanCalls++;
        return origFindResume(...args);
    }) as typeof prefixAffinity.findResumeParent;
    prefixAffinity.diagnoseResumeMiss = ((...args: Parameters<typeof origDiagMiss>) => {
        resumeScanCalls++;
        return origDiagMiss(...args);
    }) as typeof prefixAffinity.diagnoseResumeMiss;

    try {
        const subParsed1 = {
            systemInstruction: { parts: [{ text: "<swarm_worker>\nYou are worker-1." }] },
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
            contents: [{
                role: "user",
                parts: [{
                    text: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T18:31:56Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #4 for @worker-1): test\n</SYSTEM_MESSAGE>`,
                }],
            }],
        };
        const subInbound1 = makeInbound(subId, subParsed1);
        const subBinding1 = bindRequestSession(makeReq(), makeRes(), subInbound1, "google", env)!;
        assert.equal(subBinding1.sessionId, subId);
        assert.equal(subBinding1.clientProvided, true);
        const subBound1 = await prepareSessionAndHandleSideLane(makeReq(), makeRes(), subInbound1, "google", { maxTokens: 512000 } as never, env, subBinding1);
        assert.ok(subBound1);
        assert.equal(resumeScanCalls, 0, "cold-start <=2-message identified turn must skip findResumeParent / diagnoseResumeMiss");
        assert.equal(prefixAffinity.peekChain(subId), undefined, "cold-start <=2-message identified turn must not pollute trackedChains");
        assert.equal(subBound1!.session.metadata.antigravitySubagent, true);
        assert.equal(subBound1!.session.metadata.subagentKind, "swarm");
        assert.equal(subBound1!.session.metadata.parentSessionId, parentId);
        assert.notEqual(subBound1!.session.transient?.firstTurnInitDone, true, "cold-start skip must not prematurely burn firstTurnInitDone");

        // Turn 2 (> 2 messages): chain tracking engages normally.
        subBound1!.session.stats.requests = 1;
        const subParsed2 = {
            ...subParsed1,
            contents: [
                ...subParsed1.contents,
                { role: "model", parts: [{ text: "Inspecting files now." }] },
                { role: "user", parts: [{ text: "Continue to step 2." }] },
            ],
        };
        const subInbound2 = makeInbound(subId, subParsed2);
        const subBinding2 = bindRequestSession(makeReq(), makeRes(), subInbound2, "google", env)!;
        await prepareSessionAndHandleSideLane(makeReq(), makeRes(), subInbound2, "google", { maxTokens: 512000 } as never, env, subBinding2);
        assert.equal(prefixAffinity.peekChain(subId)?.depth, 3, "once >2 messages, identified chain is tracked normally");

        // 1-msg cold-start turn followed by 10-msg resumed turn on fresh session STILL triggers resume adoption.
        const preWarmInbound = makeInbound(resumedId, {
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
            contents: [{ role: "user", parts: [{ text: "ping" }] }],
        });
        const preBind = bindRequestSession(makeReq(), makeRes(), preWarmInbound, "google", env)!;
        await prepareSessionAndHandleSideLane(makeReq(), makeRes(), preWarmInbound, "google", { maxTokens: 512000 } as never, env, preBind);
        assert.equal(resumeScanCalls, 0);

        const resumedInbound = makeInbound(resumedId, {
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
            contents: [...parentTranscript, { role: "user", parts: [{ text: "resumed continuation prompt" }] }],
        });
        const resumedBind = bindRequestSession(makeReq(), makeRes(), resumedInbound, "google", env)!;
        const resumedBound = await prepareSessionAndHandleSideLane(makeReq(), makeRes(), resumedInbound, "google", { maxTokens: 512000 } as never, env, resumedBind);
        assert.ok(resumedBound);
        assert.ok(resumeScanCalls >= 1, ">2-message fresh session runs resume inheritance normally");
        assert.equal(resumedBound!.session.metadata.derivedFromSessionId, parentId, "legitimate resume parent linkage preserved");
    } finally {
        prefixAffinity.findResumeParent = origFindResume;
        prefixAffinity.diagnoseResumeMiss = origDiagMiss;
        prefixAffinity.forget(parentId);
        prefixAffinity.forget(subId);
        prefixAffinity.forget(resumedId);
        dropSessionForGc(parentId);
        dropSessionForGc(subId);
        dropSessionForGc(resumedId);
        void parentSess;
    }
});
