/**
 * #6947 (direction C1 — persistence separated from the session identity ledger),
 * ported to the Google v1internal wire codec (`googleToCore`).
 *
 * Invariants pinned here:
 *  1. `session.lastMessages` is NEVER touched by `createHandoffReply().save()`
 *     (fork invariant);
 *  2. stash ids are byte-identical to what `googleToCore` derives on client
 *     re-send (text, reasoning, tool calls, and repeated-text clusters);
 *  3. `captureHandoffJson` captures Google candidate parts and discards errors;
 *  4. folded snapshots and stale guards suppress the stash;
 *  5. the stash NEVER materializes as a row in the `messages` table, while
 *     `metadata.handoffReply` persists durably across `UnifiedStore` cold-blob
 *     split and reload;
 *  6. client re-send lands as a normal view row with the kernel-minted ref,
 *     and ref backfill never overwrites a stored ref or writes `BLOCKED`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CoreMessage } from "acp-kernel";
import {
    canonicalToolArgs,
    deriveCanonicalMessageId,
    googleToCore,
    type GoogleContent,
} from "acp-kernel/wire";
import { createSession, type Session } from "../src/session.ts";
import { captureHandoffJson, createHandoffReply } from "../src/server/handoff-response.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { loadLegacyView, planIngest, type LegacySessionLike } from "../src/storage/ingest.ts";

function tmpdir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmBestEffort(p: string): void {
    try {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
        /* leaked temp dir is harmless */
    }
}

/** Production Google v1internal request codec: what the kernel derives on re-send. */
function convo(contents: GoogleContent[]): CoreMessage[] {
    return googleToCore({ contents }).msgs as unknown as CoreMessage[];
}

function textTurn(role: "user" | "model", text: string): GoogleContent {
    return { role, parts: [{ text }] };
}

function capturedIds(session: Session): string[] {
    return (session.metadata.handoffResponse as { messages?: CoreMessage[] } | undefined)?.messages?.map((m) => m.id) ?? [];
}

/** The stashed turn-final reply rows (direction C1) decoded back to cores. */
function stashCores(session: Session): CoreMessage[] {
    const stash = session.metadata.handoffReply as { rows?: Array<{ msgId: string; content: string }> } | undefined;
    return (stash?.rows ?? []).map((r) => JSON.parse(r.content) as CoreMessage);
}

function stashMetadata(session: Session): Record<string, unknown> {
    return session.metadata.handoffReply === undefined ? {} : { handoffReply: session.metadata.handoffReply };
}

function withReply(session: Session, text: string, protocol: string | undefined = "google"): void {
    session.stats.requests = 1;
    const reply = createHandoffReply(session, () => true, protocol);
    reply.append("0", "text", text);
    reply.save();
}

test("turn-final reply is stashed for persistence WITHOUT touching lastMessages (fork invariant)", () => {
    const session = createSession("wb-google-basic");
    const tail = convo([textTurn("user", "hello")]);
    session.lastMessages = tail;
    withReply(session, "héllo world");
    const messages = session.lastMessages ?? [];
    assert.equal(session.lastMessages, tail, "lastMessages must stay the exact resident window");
    assert.equal(messages.length, 1, "reply must NOT land in lastMessages — the view is the ledger's territory");
    const stashed = stashCores(session);
    assert.equal(stashed.length, 1, "reply must be stashed in metadata.handoffReply");
    const row = stashed[0]!;
    assert.equal(row.role, "assistant");
    assert.equal(row.contentType, "text");
    assert.equal(row.text, "héllo world");
    assert.ok(row.id.startsWith("h_"), `codec id shape, got ${row.id}`);
    assert.equal(row.id, deriveCanonicalMessageId("assistant", "text", "héllo world"));
    // Export path stays untouched: metadata.handoffResponse keeps reply_N capture ids.
    assert.deepEqual(capturedIds(session), ["reply_0"]);
});

test("Google v1internal re-send through googleToCore derives the SAME ids (join stability)", () => {
    const session = createSession("wb-google-resend");
    session.lastMessages = convo([textTurn("user", "hello")]);
    withReply(session, "héllo world");
    const resent = convo([
        textTurn("user", "hello"),
        textTurn("model", "héllo world"),
    ]);
    assert.equal(resent[0]!.id, session.lastMessages![0]!.id, "user id stable across passes");
    assert.equal(resent[1]!.id, stashCores(session)[0]!.id, "stash id must match googleToCore re-send derivation");
});

test("cluster numbering matches a full googleToCore pass when reply text repeats", () => {
    const wire: GoogleContent[] = [
        textTurn("user", "ping"),
        textTurn("model", "pong"),
        textTurn("user", "ping"),
        textTurn("model", "pong"),
    ];
    const session = createSession("wb-google-cluster");
    session.lastMessages = convo(wire);
    const base = deriveCanonicalMessageId("assistant", "text", "pong");
    assert.notEqual(session.lastMessages![1]!.id, session.lastMessages![3]!.id, "fixture sanity: codec clusters repeats");
    withReply(session, "pong");
    const stashed = stashCores(session);
    const expected = convo([...wire, textTurn("model", "pong")])[4]!;
    assert.equal(stashed[0]!.id, expected.id, "third 'pong' must get the same cluster suffix googleToCore mints");
    assert.notEqual(stashed[0]!.id, base, "must not collide with cluster 0 base id");
});

test("tool calls and reasoning stash with canonical ids matching Google v1internal re-send", () => {
    const session = createSession("wb-google-tool-resend");
    session.lastMessages = convo([textTurn("user", "go")]);
    session.stats.requests = 1;
    const reply = createHandoffReply(session, () => true, "google");
    reply.append("r", "reasoning", "let me think");
    reply.append("0", "text", "looking");
    reply.tool("1", "search", "call_1", ' { "q" : 1 , "a" : 2 } ');
    reply.save();

    assert.equal((session.lastMessages ?? []).length, 1, "no push into lastMessages");
    const stashed = stashCores(session);
    assert.equal(stashed.length, 3);
    const reasoning = stashed.find((m) => m.contentType === "reasoning")!;
    const text = stashed.find((m) => m.contentType === "text")!;
    const tool = stashed.find((m) => m.contentType === "tool-call")!;
    assert.equal(tool.toolName, "search");
    assert.equal(tool.toolCallId, "call_1");
    assert.equal(
        tool.id,
        deriveCanonicalMessageId("assistant", "tool-call", canonicalToolArgs(' { "q" : 1 , "a" : 2 } '), { toolName: "search" }),
    );

    const resent = convo([
        textTurn("user", "go"),
        {
            role: "model",
            parts: [
                { thought: true, text: "let me think", thoughtSignature: "sig-xyz" },
                { text: "looking" },
                { functionCall: { id: "call_1", name: "search", args: { a: 2, q: 1 } } },
            ],
        },
        {
            role: "user",
            parts: [{ functionResponse: { id: "call_1", name: "search", response: { output: "found it" } } }],
        },
    ]);
    const resentReasoning = resent.find((m) => m.contentType === "reasoning")!;
    const resentText = resent.find((m) => m.role === "assistant" && m.contentType === "text")!;
    const resentTool = resent.find((m) => m.contentType === "tool-call")!;
    assert.equal(resentReasoning.id, reasoning.id, "reasoning msgId must match googleToCore re-send");
    assert.equal(resentText.id, text.id, "assistant text msgId must match googleToCore re-send");
    assert.equal(resentTool.id, tool.id, "tool-call msgId must match googleToCore re-send (canonical args join)");
});

test("captureHandoffJson numbers repeated mixed attachments like a full re-send without stashing their payloads", () => {
    const session = createSession("wb-google-mixed-attachments");
    const parts = [
        { text: "inspect" },
        { fileData: { mimeType: "application/pdf", fileUri: "gs://sample/report.pdf" } },
        { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
    ];
    const history = [textTurn("user", "start"), { role: "model", parts }, textTurn("user", "repeat twice")];
    session.lastMessages = convo(history);
    const content = { role: "model", parts: [...parts, ...parts] };
    const reply = createHandoffReply(session, () => true, "google");
    captureHandoffJson(reply, "google", { candidates: [{ content }] });
    reply.save();

    const rows = stashCores(session);
    assert.equal(rows.length, 4, "each text + PDF pair stays together, each PNG is distinct");
    assert.deepEqual(rows.map(m => m.text), ["inspect", "[image]", "inspect", "[image]"]);
    const resent = convo([...history, content]).slice(session.lastMessages.length);
    assert.deepEqual(rows.map((m) => m.id), resent.map((m) => m.id));
    const stored = JSON.stringify([session.metadata.handoffReply, session.metadata.handoffResponse]);
    assert.doesNotMatch(stored, /gs:\/\/sample\/report\.pdf|iVBORw0KGgo=/);
});

test("captureHandoffJson captures Google candidate parts and discards error payloads", () => {
    const session = createSession("wb-google-json");
    session.lastMessages = convo([textTurn("user", "status?")]);
    session.stats.requests = 1;
    const reply = createHandoffReply(session, () => true, "google");
    captureHandoffJson(reply, "google", {
        candidates: [
            {
                content: {
                    role: "model",
                    parts: [
                        { thought: true, text: "checking" },
                        { text: "all green" },
                        { functionCall: { id: "fc-9", name: "read_file", args: { path: "README.md" } } },
                    ],
                },
            },
        ],
    });
    reply.save();
    const stashed = stashCores(session);
    assert.equal(stashed.length, 3);
    assert.deepEqual(
        stashed.map((m) => m.contentType),
        ["reasoning", "text", "tool-call"],
    );

    const errSession = createSession("wb-google-json-err");
    errSession.lastMessages = convo([textTurn("user", "fail?")]);
    errSession.stats.requests = 1;
    const errReply = createHandoffReply(errSession, () => true, "google");
    errReply.append("0", "text", "partial");
    captureHandoffJson(errReply, "google", { error: { code: 500, message: "boom" } });
    errReply.save();
    assert.equal(errSession.metadata.handoffReply, undefined, "error JSON must discard stashed reply");
    assert.equal(errSession.metadata.handoffResponse, undefined);
});

test("folded snapshot: neither stash nor lastMessages is touched", () => {
    const session = createSession("wb-google-folded");
    const tail = convo([textTurn("user", "hello")]);
    session.lastMessages = tail;
    session.lastMessagesFolded = true;
    withReply(session, "answer");
    assert.equal(session.lastMessages, tail, "folded view must stay untouched");
    assert.equal(session.metadata.handoffReply, undefined, "folded snapshot must not stash rows");
    assert.deepEqual(capturedIds(session), ["reply_0"], "metadata capture still lands for export");
});

test("stale guards (request advance / snapshot swap) suppress the stash too", () => {
    for (const advance of [
        (session: Session) => {
            session.stats.requests++;
        },
        (session: Session) => {
            session.lastMessages = convo([textTurn("user", "new request")]);
        },
    ]) {
        const session = createSession("wb-google-stale");
        session.lastMessages = convo([textTurn("user", "hello")]);
        session.stats.requests = 1;
        const before = (session.lastMessages ?? []).length;
        const reply = createHandoffReply(session, () => true, "google");
        reply.append("0", "text", "old answer");
        advance(session);
        reply.save();
        assert.equal((session.lastMessages ?? []).length, before, "no touch for stale response");
        assert.equal(session.metadata.handoffResponse, undefined);
        assert.equal(session.metadata.handoffReply, undefined, "stale response must not stash rows");
    }
});

function mkLegacy(
    id: string,
    lastMessages: CoreMessage[],
    byRaw: Record<string, string>,
    metadata: Record<string, unknown> = {},
): LegacySessionLike {
    return {
        id,
        createdAt: 1_000,
        lastSeen: 2_000,
        meta: { protocol: "google" },
        stats: { requests: 1 },
        metadata,
        state: {
            blocks: [],
            messageRefs: { byRaw, byRef: {} },
            nextBlockId: 1,
            nextRunId: 1,
        },
        blockContents: new Map(),
        lastMessages,
        lastMessagesFolded: false,
    } as LegacySessionLike;
}

function turnFinalPair(): { user: CoreMessage; reply: CoreMessage; metadata: Record<string, unknown> } {
    const session = createSession("wb-google-store-pair");
    session.lastMessages = convo([textTurn("user", "install it")]);
    withReply(session, "done: installed");
    const user = session.lastMessages![0]!;
    const reply = stashCores(session)[0]!;
    return { user, reply, metadata: stashMetadata(session) };
}

test("store: stash never reaches messages table, yet metadata.handoffReply persists across cold-blob split and reload", () => {
    const dir = tmpdir("bili-6947-table-");
    const dbPath = path.join(dir, "index.db");
    try {
        const { user, reply, metadata } = turnFinalPair();
        const store = UnifiedStore.open(dbPath);
        try {
            assert.equal(store.ingestSession(planIngest(mkLegacy("s6947", [user], {}, metadata))), true);
            const rows = store.getMessages("s6947");
            assert.equal(
                rows.length,
                1,
                `only the user view row may exist (got ${rows.length}: ${JSON.stringify(rows.map((r) => [r.seq, r.msgId, r.ref ?? "null"]))})`,
            );
            assert.equal(rows[0]!.msgId, user.id);
        } finally {
            store.close();
        }

        // Reopen from disk to prove metadata.handoffReply survives Wave 4.3 cold-blob persistence & reload.
        const reopened = UnifiedStore.open(dbPath);
        try {
            const sessionRow = reopened.getSessionRow("s6947");
            assert.ok(sessionRow, "reopened store must load session row");
            const legacy = loadLegacyView({
                session: sessionRow,
                blocks: reopened.getBlocks("s6947"),
                messages: reopened.getMessages("s6947"),
                refs: reopened.getRefs("s6947"),
                deadRefs: reopened.getDeadRefs("s6947"),
            });
            const reloadedStash = legacy.metadata.handoffReply as { request?: number; rows?: Array<{ msgId: string; content: string }> } | undefined;
            assert.ok(reloadedStash && Array.isArray(reloadedStash.rows) && reloadedStash.rows.length === 1, "handoffReply must round-trip across store reload");
            assert.equal(reloadedStash.rows[0]!.msgId, reply.id);
            assert.equal((JSON.parse(reloadedStash.rows[0]!.content) as CoreMessage).text, "done: installed");
        } finally {
            reopened.close();
        }
    } finally {
        rmBestEffort(dir);
    }
});

test("store: client re-send lands as a normal view row with kernel-minted ref and contiguous seq", () => {
    const dir = tmpdir("bili-6947-resend-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const { user, reply, metadata } = turnFinalPair();
            assert.equal(
                store.ingestSession(planIngest(mkLegacy("s6947r", [user, reply], { [reply.id]: "m00002" }, metadata))),
                true,
            );
            const rows = store.getMessages("s6947r");
            assert.equal(rows.length, 2);
            assert.equal(rows.find((r) => r.msgId === reply.id)?.ref, "m00002", "kernel-minted ref lands at insert time");
            assert.equal(rows.find((r) => r.msgId === user.id)?.seq, 0, "view row seqs stay contiguous");
            assert.equal(rows.find((r) => r.msgId === reply.id)?.seq, 1, "re-sent reply takes seq 1");
        } finally {
            store.close();
        }
    } finally {
        rmBestEffort(dir);
    }
});

test("store: ref backfill never rewrites a stored ref and never writes BLOCKED", () => {
    const dir = tmpdir("bili-6947-guard-");
    try {
        const store = UnifiedStore.open(path.join(dir, "index.db"));
        try {
            const session = createSession("wb-google-blocked");
            session.lastMessages = convo([textTurn("user", "install it")]);
            withReply(session, "blocked reply");
            const u2 = session.lastMessages![0]!;
            const r2 = stashCores(session)[0]!;
            const md2 = stashMetadata(session);
            assert.equal(store.ingestSession(planIngest(mkLegacy("s6947g", [u2, r2], { [r2.id]: "m00002" }, md2))), true);
            assert.equal(store.ingestSession(planIngest(mkLegacy("s6947g", [u2, r2], { [r2.id]: "BLOCKED" }, md2))), true);
            const row = store.getMessages("s6947g").find((r) => r.msgId === r2.id)!;
            assert.equal(row.ref, "m00002", "stored ref is frozen; backfill never rewrites or writes BLOCKED");
        } finally {
            store.close();
        }
    } finally {
        rmBestEffort(dir);
    }
});
