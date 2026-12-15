import { test } from "node:test";
import assert from "node:assert/strict";
import { affinityToken, clientConversationHeader, codexTurnIdentity, preferPromptCacheKeyIdentity } from "../src/session-id.ts";
import type { ConversationIdentity } from "acp-kernel/wire";

const fpIdentity = (value: string): ConversationIdentity => ({ value, source: "content-fingerprint", clientProvided: false });

test("preferPromptCacheKeyIdentity: fingerprint + prompt_cache_key → stable client-provided identity (omp stateless replay)", () => {
    const body1 = { prompt_cache_key: "01a03971-c498-7000-a904-1c6bb148cccf" };
    const body2 = { prompt_cache_key: "01a03971-c498-7000-a904-1c6bb148cccf" };
    const id1 = preferPromptCacheKeyIdentity(fpIdentity("fp-turn-1"), body1);
    const id2 = preferPromptCacheKeyIdentity(fpIdentity("fp-turn-2"), body2);
    assert.ok(id1 && id2);
    assert.equal(id1.source, "prompt-cache-key");
    assert.equal(id1.value, "01a03971-c498-7000-a904-1c6bb148cccf");
    assert.equal(id1.value, id2.value);
    assert.equal(id1.clientProvided, true);
});

test("preferPromptCacheKeyIdentity: stronger signals win over prompt_cache_key", () => {
    const pckBody = { prompt_cache_key: "cache-key-x" };
    const header = preferPromptCacheKeyIdentity(
        { value: "hdr-conv-1", source: "header", clientProvided: true },
        pckBody,
    );
    assert.equal(header!.source, "header");
    assert.equal(header!.value, "hdr-conv-1");
    const bodySession = preferPromptCacheKeyIdentity(
        { value: "sess-1", source: "body-session", clientProvided: true },
        pckBody,
    );
    assert.equal(bodySession!.source, "body-session");
    const prevResp = preferPromptCacheKeyIdentity(
        { value: "resp_1", source: "previous-response", clientProvided: false },
        pckBody,
    );
    assert.equal(prevResp!.source, "previous-response");
});

test("preferPromptCacheKeyIdentity: no/blank/non-string prompt_cache_key keeps fingerprint", () => {
    const pckBodies: Record<string, unknown>[] = [
        {},
        { prompt_cache_key: "   " },
        { prompt_cache_key: 42 },
    ];
    for (const body of pckBodies) {
        const id = preferPromptCacheKeyIdentity(fpIdentity("fp-keep"), body);
        assert.equal(id!.source, "content-fingerprint");
        assert.equal(id!.clientProvided, false);
    }
    assert.equal(preferPromptCacheKeyIdentity(undefined, { prompt_cache_key: "x" }), undefined);
});

test("preferPromptCacheKeyIdentity: client-provided value IS the session id, stable across growing turns (#286)", () => {
    const body = { prompt_cache_key: "pck-omp-1" };
    const id1 = preferPromptCacheKeyIdentity(fpIdentity("fp-1"), body)!;
    const id2 = preferPromptCacheKeyIdentity(fpIdentity("fp-2"), body)!;
    assert.equal(id1.value, id2.value);
    assert.equal(affinityToken(id1), "pck-omp-1");
});

test("affinityToken: uses client signal when present (passthrough, preserves ses_ format)", () => {
    const t = affinityToken({ value: "ses_opencode_xyz", source: "header", clientProvided: true });
    assert.equal(t, "ses_opencode_xyz");
});

test("affinityToken: generated identities are never forwarded upstream", () => {
    assert.equal(affinityToken({ value: "generated-random", source: "generated", clientProvided: false }), undefined);
});

test("clientConversationHeader: reads known session header names in priority order", () => {
    // Claude Code's true per-session UUID is the strongest signal and wins
    // over any other session header (only claude-code-family clients send it).
    assert.equal(clientConversationHeader({ "x-claude-code-session-id": "S", "x-session-affinity": "A" }), "S");
    assert.equal(clientConversationHeader({ "x-claude-code-session-id": "S" }), "S");
    assert.equal(clientConversationHeader({ "x-session-affinity": "A", "x-acp-session": "B" }), "A");
    assert.equal(clientConversationHeader({ "x-acp-session": "B" }), "B");
    assert.equal(clientConversationHeader({ "x-session-id": "C" }), "C");
    assert.equal(clientConversationHeader({ "x-opencode-session": "D" }), "D");
    assert.equal(clientConversationHeader({ "session-id": "E" }), "E");
    assert.equal(clientConversationHeader({ session_id: "F" }), "F");
    assert.equal(clientConversationHeader({}), undefined);
    // #2779: OpenCode 2.x ships its own id ONLY in x-opencode-session-id; the
    // inherited affinity values ride x-session-affinity / x-session-id /
    // x-opencode-session alongside it and must not win.
    assert.equal(clientConversationHeader({ "x-opencode-session-id": "N", "x-session-affinity": "A", "x-session-id": "I", "x-opencode-session": "O" }), "N");
    assert.equal(clientConversationHeader({ "x-opencode-session-id": "N" }), "N");
    // Blank native header falls back to the affinity chain below it.
    assert.equal(clientConversationHeader({ "x-opencode-session-id": "   ", "x-session-affinity": "A" }), "A");
    // Client-specific headers above it keep their precedence.
    assert.equal(clientConversationHeader({ "x-claude-code-session-id": "S", "x-opencode-session-id": "N" }), "S");
    assert.equal(clientConversationHeader({ "x-mavis-session-id": "M", "x-opencode-session-id": "N" }), "M");
    // Explicit plugin identity still outranks everything else.
    assert.equal(clientConversationHeader({ "x-bili-plugin": "opencode", "x-bili-plugin-conversation": "P", "x-opencode-session-id": "N" }), "P");
});

test("affinityToken: client-provided identity passes through verbatim (credentials never in scope)", () => {
    // affinityToken receives only the resolved identity object
    // ({ value, source, clientProvided }) — never raw headers or the
    // API key — so credential leakage is impossible by construction.
    const token = affinityToken({ value: "client-session", source: "body-session", clientProvided: true });
    assert.equal(token, "client-session");
});

// ---- codexTurnIdentity (#316 / PR-A): codex turn-metadata partitioning ----

const ROOT_SESSION = "01a048b8-c704-7c00-8000-000000000000";
const SUB_THREAD = "01a048b8-c728-7c00-8000-000000000000";
const rootMeta = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ request_kind: "turn", thread_source: "user", thread_id: ROOT_SESSION, turn_id: "turn-1", window_id: "win-1", ...over });
const subMeta = (over: Record<string, unknown> = {}) =>
    JSON.stringify({ request_kind: "turn", thread_source: "subagent", thread_id: SUB_THREAD, turn_id: "turn-2", window_id: "win-1", ...over });

test("codexTurnIdentity: thread_source user → undefined (legacy precedence chain owns the root id)", () => {
    const id = codexTurnIdentity({
        "session-id": ROOT_SESSION,
        "thread-id": ROOT_SESSION,
        "x-codex-turn-metadata": rootMeta(),
    });
    assert.equal(id, undefined, "validated root turn must fall through to the legacy chain (stronger headers may win)");
});

test("codexTurnIdentity: thread_source subagent → thread-id header (fresh per-thread state, #150)", () => {
    // A subagent REUSES the root's session-id header but carries its own
    // thread-id — it must resolve to the thread-id, NOT the root session.
    const id = codexTurnIdentity({
        "session-id": ROOT_SESSION,
        "thread-id": SUB_THREAD,
        "x-codex-turn-metadata": subMeta(),
    });
    assert.deepEqual(id, { value: SUB_THREAD, threadSource: "subagent" });
});

test("codexTurnIdentity: root identity is stable across turns (turn_id/window_id churn is irrelevant)", () => {
    const a = codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": rootMeta({ turn_id: "turn-1", window_id: "w1" }) });
    const b = codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": rootMeta({ turn_id: "turn-99", window_id: "w42" }) });
    assert.deepEqual(a, b);
    assert.equal(a, undefined);
});

test("codexTurnIdentity: metadata.thread_id must equal the thread-id header (cross-check, PR #249)", () => {
    // metadata says one thread, header says another → do not trust.
    const mismatch = codexTurnIdentity({
        "session-id": ROOT_SESSION,
        "thread-id": SUB_THREAD,
        "x-codex-turn-metadata": rootMeta({ thread_id: "01a048b8-ffff-7c00-8000-000000000000" }),
    });
    assert.equal(mismatch, undefined);
    // header missing entirely → do not trust.
    const noHeader = codexTurnIdentity({
        "session-id": ROOT_SESSION,
        "x-codex-turn-metadata": subMeta(),
    });
    assert.equal(noHeader, undefined);
});

test("codexTurnIdentity: JSON parse failure / non-object → do not trust (legacy chain)", () => {
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": "{not json" }), undefined);
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": "42" }), undefined);
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": "[1,2,3]" }), undefined);
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": "null" }), undefined);
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": "   " }), undefined);
});

test("codexTurnIdentity: non-string/missing thread_source → do not trust (legacy chain)", () => {
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": rootMeta({ thread_source: undefined }) }), undefined);
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": rootMeta({ thread_source: 42 }) }), undefined);
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": rootMeta({ thread_source: "  " }) }), undefined);
    assert.equal(codexTurnIdentity({ "session-id": ROOT_SESSION, "thread-id": ROOT_SESSION, "x-codex-turn-metadata": rootMeta({ thread_id: 123 }) }), undefined);
});

test("codexTurnIdentity: any non-user thread_source partitions by thread-id (guardian family, #150)", () => {
    // codex ThreadSource serializes more than user/subagent: review sessions
    // send "guardian_review", the guardian-v2 async scorer sends
    // "guardian_classifier" (Feature string), and memory consolidation sends
    // "memory_consolidation". All are internal threads that must NOT inherit
    // the root session's compression state — the discrimination is inverted:
    // only "user" joins the root, everything else gets its own thread state.
    for (const source of ["subagent", "guardian_review", "guardian_classifier", "memory_consolidation", "collab_spawn", "system"]) {
        const id = codexTurnIdentity({
            "session-id": ROOT_SESSION,
            "thread-id": SUB_THREAD,
            "x-codex-turn-metadata": subMeta({ thread_source: source, thread_id: SUB_THREAD }),
        });
        assert.deepEqual(id, { value: SUB_THREAD, threadSource: source }, `thread_source=${source}`);
    }
});

test("codexTurnIdentity: user turn with no session-id header → do not trust (legacy chain)", () => {
    assert.equal(codexTurnIdentity({ "thread-id": ROOT_SESSION, "x-codex-turn-metadata": rootMeta() }), undefined);
});

test("codexTurnIdentity: no metadata header (omp / other Responses clients) → undefined, legacy chain untouched", () => {
    // omp-style stateless replay: prompt_cache_key identity, no codex headers.
    // codexTurnIdentity must return undefined so the pck promotion chain runs.
    const id = codexTurnIdentity({});
    assert.equal(id, undefined);
    const body = { prompt_cache_key: "omp-pck-1" };
    const promoted = preferPromptCacheKeyIdentity(fpIdentity("fp-omp"), body);
    assert.equal(promoted!.source, "prompt-cache-key");
    assert.equal(promoted!.value, "omp-pck-1");
});
