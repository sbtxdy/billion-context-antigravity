// #4305 regression: after a mid-conversation model/upstream switch the ref
// ledger restarts while the visible history keeps citing previous-generation
// refs — the standing generation-boundary note must be detected ONCE from
// that residue and ride every subsequent request byte-stably.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoreMessage } from "acp-kernel";
import { createSession, type Session } from "../src/session.js";
import { detectGenerationBoundary, GENERATION_BOUNDARY_NOTE, readGenerationBoundary } from "../src/generation-boundary.js";
import { PROJECT_ATTRIBUTION_LINE, withProjectAttribution } from "../src/compress-tool.js";

const msg = (id: string, text: string): CoreMessage => ({ id, role: "user", contentType: "text", text });

function sessionWithFrontier(frontier: number): Session {
    const s = createSession(`genb-${Math.random().toString(36).slice(2)}`);
    const byRef: Record<string, string> = {};
    for (let i = 1; i <= frontier; i++) byRef[`m${String(i).padStart(5, "0")}`] = `raw-${i}`;
    s.state.messageRefs.byRef = byRef;
    return s;
}

test("#4305: two distinct above-frontier citations detect and persist the verdict", () => {
    const s = sessionWithFrontier(10);
    const messages = [
        msg("a", "Compressed b7 covering m00042–m00051, summary attached."),
        msg("b", "The earlier acp_status report listed range m00060–m00071 as compressible."),
    ];
    const logs: string[] = [];
    const active = detectGenerationBoundary(s, messages, (_l, m) => logs.push(m));
    assert.equal(active, true, "note rides the request that detected the residue");
    const rec = readGenerationBoundary(s);
    assert.ok(rec, "verdict persisted in session metadata");
    assert.equal(rec?.frontier, "m00010");
    // Early-exit by design: the first message already carries two distinct stale
    // refs, so the second one is never scanned — maxStaleRef records what was seen.
    assert.equal(rec?.maxStaleRef, "m00051");
    assert.equal(logs.length, 1, "detection logged exactly once");
    assert.match(logs[0], /\[acp-gen-boundary\]/);
});

test("#4305: citations at or below the frontier never trigger", () => {
    const s = sessionWithFrontier(10);
    const messages = [msg("a", "compress m00003–m00007 please"), msg("b", "and m00010 was the last one")];
    assert.equal(detectGenerationBoundary(s, messages), false);
    assert.equal(readGenerationBoundary(s), undefined, "no metadata written");
});

test("#4305: one stray above-frontier token (repeated) is not evidence — distinctness guard", () => {
    const s = sessionWithFrontier(10);
    const messages = [msg("a", "refs m00042 m00042 m00042 keep failing")];
    assert.equal(detectGenerationBoundary(s, messages), false);
    assert.equal(readGenerationBoundary(s), undefined);
});

test("#4305: fresh session (no mapped refs yet) detects on stale residue", () => {
    const s = sessionWithFrontier(0);
    const messages = [msg("a", "old receipt says compress m09631–m09640"), msg("b", "and m9612 did too")];
    assert.equal(detectGenerationBoundary(s, messages), true);
    assert.equal(readGenerationBoundary(s)?.frontier, "");
});

test("#4305: tag-shaped residue (surviving ACP tags) is detected too", () => {
    const s = sessionWithFrontier(10);
    const tagged = "\x3cacp tokens=\"5\" type=\"text\"\x3em00077\x3c/acp\x3e\nhello";
    const messages = [msg("a", tagged), msg("b", "also saw m00088 quoted earlier")];
    assert.equal(detectGenerationBoundary(s, messages), true);
    assert.equal(readGenerationBoundary(s)?.maxStaleRef, "m00088");
});

test("#4305: prose with a single stray m-shaped word does not trigger", () => {
    const s = sessionWithFrontier(10);
    const messages = [msg("a", "the variable m12345 is out of scope here")];
    assert.equal(detectGenerationBoundary(s, messages), false);
});

test("#4305: already-detected sessions short-circuit — no rescan, still active", () => {
    const s = sessionWithFrontier(10);
    detectGenerationBoundary(s, [msg("a", "m00042 and m00051"), msg("b", "more")]);
    const logs: string[] = [];
    assert.equal(detectGenerationBoundary(s, [], (_l, m) => logs.push(m)), true, "verdict survives with empty history");
    assert.equal(logs.length, 0, "no second detection log");
});

test("#4305: readGenerationBoundary rejects malformed records", () => {
    const s = sessionWithFrontier(10);
    s.metadata!.generationBoundary = { at: "nope" };
    assert.equal(readGenerationBoundary(s), undefined);
    s.metadata!.generationBoundary = {};
    assert.equal(readGenerationBoundary(s), undefined);
    assert.equal(detectGenerationBoundary(s, []), false, "malformed record re-detects instead of trusting it");
});

test("#4305: the note is a static string naming the reset and the authority", () => {
    assert.ok(GENERATION_BOUNDARY_NOTE.length > 100);
    assert.ok(GENERATION_BOUNDARY_NOTE.includes("m00001"), "names the restart point");
    assert.ok(GENERATION_BOUNDARY_NOTE.includes("acp_status"), "points at the live authority");
    const attributed = withProjectAttribution("standing prompt");
    assert.ok(attributed.endsWith(PROJECT_ATTRIBUTION_LINE), "project attribution line stays outermost on the standing prompt");
});

test("#4305: in-band system messages (e.g. codemode_catalog with m00150–m00220 example) never trigger", () => {
    const s = sessionWithFrontier(10);
    const messages: CoreMessage[] = [
        {
            id: "sys-patch",
            role: "system",
            contentType: "text",
            text: "Updated system prompt section \"codemode_catalog\"\n- compress: each block starts with its 'm00150–m00220 optional topic' header line",
        },
    ];
    assert.equal(detectGenerationBoundary(s, messages), false, "system catalog example refs are not previous-generation residue");
    assert.equal(readGenerationBoundary(s), undefined);
});

test("#4305: mid-session turns (stats.requests > 1) never newly latch a generation boundary and break prefix cache", () => {
    const s = sessionWithFrontier(17);
    s.stats.requests = 1;
    // Turn 1 had no stale refs -> no boundary latched on the first request.
    assert.equal(detectGenerationBoundary(s, [msg("u1", "hello")]), false);
    // Turn 2+ (requests > 1): a tool result or user message quotes m00047/m00048 or m00150/m00220.
    s.stats.requests = 6;
    const midSessionMessages: CoreMessage[] = [
        msg("u1", "hello"),
        {
            id: "tool-1",
            role: "tool",
            contentType: "tool-result",
            text: "inspected session file: m00047, m00048, and m00150–m00220",
        },
    ];
    assert.equal(detectGenerationBoundary(s, midSessionMessages), false, "must not flip mid-session and mutate the standing system prompt");
    assert.equal(readGenerationBoundary(s), undefined);
});
