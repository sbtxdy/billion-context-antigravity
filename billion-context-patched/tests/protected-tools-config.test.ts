import { test } from "node:test";
import assert from "node:assert/strict";
import {
    coveredMessageIds,
    createCore,
    createInitialState,
    defaultConfig,
    refForRaw,
    validateConfig,
    type CoreMessage,
} from "acp-kernel";
import { googleToCore, type GoogleContent, type GoogleRequestBody } from "acp-kernel/wire";
import { parseCompressSettings } from "../src/config.ts";
import { mergeCompress, resolveRequestConfig } from "../src/compress-settings.ts";

const KERNEL_HAS_PRESERVE_RECENT = validateConfig({
    ...defaultConfig(100_000),
    preserveRecentTools: 42 as unknown as string[],
}).some((e) => e.includes("preserveRecentTools"));
const SKIP_PRESERVE_RECENT = KERNEL_HAS_PRESERVE_RECENT
    ? false
    : "needs acp-kernel >= 0.0.93 (preserveRecentTools)";

// --- 1. parseCompressSettings validation ------------------------------------

test("parseCompressSettings validates all tool/user protection arrays and trims entries", () => {
    // neverPreserveRecentTools accepts explicit [] escape hatch
    assert.deepEqual(
        parseCompressSettings({ neverPreserveRecentTools: [" decompress ", "read*"] })?.neverPreserveRecentTools,
        ["decompress", "read*"],
    );
    assert.deepEqual(
        parseCompressSettings({ neverPreserveRecentTools: [] })?.neverPreserveRecentTools,
        [],
    );
    for (const bad of ["read", [42], [""], ["   "], ["read", null]]) {
        assert.equal(
            parseCompressSettings({ neverPreserveRecentTools: bad }),
            undefined,
            `should reject neverPreserveRecentTools=${JSON.stringify(bad)}`,
        );
    }

    // preserveRecentTools, protectedLatestTools, protectedTools, protectedUserPatterns all reject [] and malformed items
    assert.deepEqual(parseCompressSettings({ preserveRecentTools: [" read "] })?.preserveRecentTools, ["read"]);
    assert.deepEqual(
        parseCompressSettings({ protectedLatestTools: [" todo_list ", "update_steps"] })?.protectedLatestTools,
        ["todo_list", "update_steps"],
    );
    assert.deepEqual(
        parseCompressSettings({ protectedTools: [" skill ", "skill_*", "mcp_agyrs/*"] })?.protectedTools,
        ["skill", "skill_*", "mcp_agyrs/*"],
    );
    assert.deepEqual(
        parseCompressSettings({ protectedUserPatterns: [" [KEEP-TASK] ", "PIN:"] })?.protectedUserPatterns,
        ["[KEEP-TASK]", "PIN:"],
    );

    for (const key of ["preserveRecentTools", "protectedLatestTools", "protectedTools", "protectedUserPatterns"] as const) {
        for (const bad of ["single", [], [42], [""], ["   "], ["ok", null]]) {
            assert.equal(
                parseCompressSettings({ [key]: bad }),
                undefined,
                `should reject ${key}=${JSON.stringify(bad)}`,
            );
        }
    }
});

// --- 2. mergeCompress deepest-wins & [] escape-hatch replace semantics ------

test("mergeCompress enforces deepest-wins whole-array replace including [] escape hatch", () => {
    const mergedNever = mergeCompress(
        { neverPreserveRecentTools: ["read", "bash"], tiers: true },
        { neverPreserveRecentTools: ["decompress", "search_context", "bash"] },
        { tiers: false },
    );
    assert.deepEqual(mergedNever.neverPreserveRecentTools, ["decompress", "search_context", "bash"]);
    assert.equal(mergedNever.tiers, false);

    // Explicit [] at provider/model level replaces shallower list rather than falling back.
    assert.deepEqual(
        mergeCompress({ neverPreserveRecentTools: ["read"] }, { neverPreserveRecentTools: [] }, undefined).neverPreserveRecentTools,
        [],
    );
    assert.deepEqual(
        mergeCompress({ neverPreserveRecentTools: ["read"] }, { neverPreserveRecentTools: ["bash"] }, { neverPreserveRecentTools: [] }).neverPreserveRecentTools,
        [],
    );
    assert.equal(mergeCompress(undefined, undefined, undefined).neverPreserveRecentTools, undefined);

    // Sibling protection arrays merge independently without clobbering one another.
    const combined = mergeCompress(
        {
            protectedTools: ["skill"],
            protectedLatestTools: ["todo_list"],
            preserveRecentTools: ["bash"],
            protectedUserPatterns: ["[PIN]"],
        },
        {
            protectedLatestTools: ["update_steps"],
            preserveRecentTools: ["read"],
        },
        {
            protectedUserPatterns: ["[LIVE-TASK]"],
        },
    );
    assert.deepEqual(combined.protectedTools, ["skill"]);
    assert.deepEqual(combined.protectedLatestTools, ["update_steps"]);
    assert.deepEqual(combined.preserveRecentTools, ["read"]);
    assert.deepEqual(combined.protectedUserPatterns, ["[LIVE-TASK]"]);
});

// --- 3. resolveRequestConfig passthrough onto kernel Config -----------------

test("resolveRequestConfig passes all protection arrays through to kernel Config", () => {
    const base = defaultConfig(200_000);
    const routes = {
        "https://daily-cloudcode-pa.googleapis.com": {
            compress: {
                neverPreserveRecentTools: ["decompress", "bash"],
                protectedLatestTools: ["update_steps"],
                protectedTools: ["skill", "skill_*"],
            },
            models: {
                "gemini-4-*": {
                    compress: {
                        neverPreserveRecentTools: [],
                        preserveRecentTools: ["read_file"],
                        protectedUserPatterns: ["[KEEP-ME]"],
                    },
                },
            },
        },
    };

    const tuned = resolveRequestConfig(
        base,
        routes,
        "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent",
        "gemini-4-neon-xhigh",
        512_000,
    );
    assert.deepEqual(tuned.neverPreserveRecentTools, []);
    assert.deepEqual(tuned.preserveRecentTools, ["read_file"]);
    assert.deepEqual(tuned.protectedLatestTools, ["update_steps"]);
    assert.deepEqual(tuned.protectedTools, ["skill", "skill_*"]);
    assert.deepEqual(tuned.protectedUserPatterns, ["[KEEP-ME]"]);
    assert.equal(typeof tuned.isMessageProtected, "function");
    assert.equal(
        tuned.isMessageProtected!({ id: "u1", role: "user", contentType: "text", text: "Please [KEEP-ME] intact" }),
        true,
    );
    assert.equal(
        tuned.isMessageProtected!({ id: "a1", role: "assistant", contentType: "text", text: "Echo [KEEP-ME]" }),
        false,
        "protectedUserPatterns must match user messages only",
    );

    // Unset leaves defaults intact (neverPreserveRecentTools/preserveRecentTools undefined, protected* empty)
    const untouched = resolveRequestConfig(base, {}, undefined, "gemini-4-neon-xhigh", 200_000, {});
    assert.equal(untouched.neverPreserveRecentTools, undefined);
    assert.equal(untouched.preserveRecentTools, undefined);
    assert.deepEqual(untouched.protectedLatestTools, []);
    assert.deepEqual(untouched.protectedTools, []);
    assert.equal(untouched.protectedUserPatterns, undefined);
});

// --- 4. Google v1internal kernel end-to-end enforcement ---------------------

function makeGoogleReadBody(): GoogleRequestBody {
    const contents: GoogleContent[] = [
        { role: "user", parts: [{ text: "message 0 start of a long working session" }] },
        { role: "model", parts: [{ functionCall: { id: "read-1", name: "read", args: { path: "src/server.ts" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "read-1", name: "read", response: { output: `file body ${"y".repeat(400)}` } } }] },
    ];
    for (let i = 0; i < 8; i++) {
        contents.push({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `tail message ${i} ${"x".repeat(200)}` }] });
    }
    return { contents };
}

function foldGoogleReadTurn(
    neverList: string[] | undefined,
    preserveList?: string[],
): { errors: string[]; warnings: string[]; blocksCreated: number; readCovered: boolean } {
    const core = createCore();
    const state = createInitialState();
    const config = {
        ...defaultConfig(200_000),
        preserveRecentMessages: 12,
        preserveRecentTokens: 0,
        compress: { ...defaultConfig(200_000).compress, minCompressRange: 0 },
        ...(neverList !== undefined ? { neverPreserveRecentTools: neverList } : {}),
        ...(preserveList !== undefined ? { preserveRecentTools: preserveList } : {}),
    };
    const { msgs } = googleToCore(makeGoogleReadBody());
    const turn = core.processTurn({ messages: msgs, state, config, tokenCount: 9999, renderTags: "text-only" });
    const readCall = msgs.find((m) => m.contentType === "tool-call" && m.toolCallId === "read-1")!;
    const readResult = msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === "read-1")!;
    const res = core.applyCompression({
        ranges: [
            {
                startRef: turn.state.messageRefs.byRaw[readCall.id]!,
                endRef: turn.state.messageRefs.byRaw[readResult.id]!,
                summary: "fold the freshly-read file body away ".repeat(3),
            },
        ],
        state: turn.state,
        config,
        messages: turn.messages,
    });
    const covered = coveredMessageIds(res.state);
    return {
        errors: res.result.errors,
        warnings: res.result.warnings,
        blocksCreated: res.result.blocksCreated,
        readCovered: covered.has(readResult.id),
    };
}

test("Google v1internal: neverPreserveRecentTools default folds fresh read, while omitting read or [] protects it", () => {
    const def = foldGoogleReadTurn(undefined);
    assert.equal(def.errors.length, 0, `no errors: ${def.errors.join("; ")}`);
    assert.ok(def.readCovered, "default list excludes read from recent zone so it folds");

    const withoutRead = foldGoogleReadTurn(["decompress", "search_context", "bash"]);
    assert.equal(withoutRead.blocksCreated, 0);
    assert.match([...withoutRead.errors, ...withoutRead.warnings].join(" "), /protected/i);
    assert.equal(withoutRead.readCovered, false);

    const escapeHatch = foldGoogleReadTurn([]);
    assert.equal(escapeHatch.blocksCreated, 0);
    assert.match([...escapeHatch.errors, ...escapeHatch.warnings].join(" "), /protected/i);
    assert.equal(escapeHatch.readCovered, false);
});

test("Google v1internal: preserveRecentTools subtracts from built-in and explicit never lists", { skip: SKIP_PRESERVE_RECENT }, () => {
    const fromDefault = foldGoogleReadTurn(undefined, ["read"]);
    assert.equal(fromDefault.blocksCreated, 0);
    assert.match([...fromDefault.errors, ...fromDefault.warnings].join(" "), /protected/i);
    assert.equal(fromDefault.readCovered, false);

    const fromExplicit = foldGoogleReadTurn(["decompress", "search_context", "read", "bash"], ["read"]);
    assert.equal(fromExplicit.blocksCreated, 0);
    assert.equal(fromExplicit.readCovered, false);

    const nonMatch = foldGoogleReadTurn(undefined, ["grep"]);
    assert.equal(nonMatch.errors.length, 0);
    assert.equal(nonMatch.readCovered, true);
});

function makeGoogleTodoBody(): GoogleRequestBody {
    const contents: GoogleContent[] = [
        { role: "user", parts: [{ text: "message 0 start of a long working session" }] },
    ];
    for (const rev of [1, 2, 3]) {
        contents.push({
            role: "model",
            parts: [{ functionCall: { id: `todo-${rev}`, name: "todo_list", args: { revision: rev } } }],
        });
        contents.push({
            role: "user",
            parts: [{ functionResponse: { id: `todo-${rev}`, name: "todo_list", response: { output: `todo revision ${rev} snapshot` } } }],
        });
    }
    for (let i = 0; i < 30; i++) {
        contents.push({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `tail message ${i} ${"x".repeat(500)}` }] });
    }
    return { contents };
}

test("Google v1internal: protectedLatestTools carves out only the latest instance while default off folds all", () => {
    const { msgs } = googleToCore(makeGoogleTodoBody());
    const latestCall = msgs.find((m) => m.contentType === "tool-call" && m.toolCallId === "todo-3")!;
    const latestResult = msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === "todo-3")!;
    const spanEnd = msgs.find((m) => m.contentType === "text" && m.text?.startsWith("tail message 20"))!;

    const core = createCore();
    const cfgOn = { ...defaultConfig(200_000), protectedLatestTools: ["todo_list"], preserveRecentMessages: 0, preserveRecentTokens: 0 };
    const turn = core.processTurn({ messages: msgs, state: createInitialState(), config: cfgOn, tokenCount: 9999, renderTags: "text-only" });
    const refOf = (m: CoreMessage): string | null => refForRaw(turn.state.messageRefs, m.id);
    assert.equal(refOf(latestCall), "BLOCKED");
    assert.equal(refOf(latestResult), "BLOCKED");

    const res = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: refOf(spanEnd)!, summary: "fold early history including todo snapshots ".repeat(3) }],
        state: turn.state,
        config: cfgOn,
        messages: turn.messages,
    });
    assert.equal(res.result.errors.length, 0, `no errors: ${res.result.errors.join("; ")}`);
    const covered = coveredMessageIds(res.state);
    assert.ok(!covered.has(latestCall.id) && !covered.has(latestResult.id), "latest todo pair survives");

    const turn2 = core.processTurn({ messages: msgs, state: res.state, config: cfgOn, tokenCount: 9999, renderTags: "text-only" });
    const remaining = turn2.messages.filter((m) => m.contentType === "tool-call" && m.toolName === "todo_list");
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]!.toolCallId, "todo-3");

    // Default off folds every todo snapshot
    const cfgOff = { ...defaultConfig(200_000), preserveRecentMessages: 0, preserveRecentTokens: 0 };
    const turnOff = core.processTurn({ messages: msgs, state: createInitialState(), config: cfgOff, tokenCount: 9999, renderTags: "text-only" });
    const resOff = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: refForRaw(turnOff.state.messageRefs, spanEnd.id)!, summary: "fold all todo snapshots ".repeat(3) }],
        state: turnOff.state,
        config: cfgOff,
        messages: turnOff.messages,
    });
    assert.equal(resOff.result.errors.length, 0);
    const turnOff2 = core.processTurn({ messages: msgs, state: resOff.state, config: cfgOff, tokenCount: 9999, renderTags: "text-only" });
    assert.equal(turnOff2.messages.filter((m) => m.contentType === "tool-call" && m.toolName === "todo_list").length, 0);
});

test("Google v1internal: protectedTools protects every matching tool pair case-insensitively", () => {
    const contents: GoogleContent[] = [
        { role: "user", parts: [{ text: "start of session loading skills and reading config" }] },
    ];
    for (const name of ["alpha", "beta"]) {
        contents.push({ role: "model", parts: [{ functionCall: { id: `sk-${name}`, name: "skill", args: { skill: name } } }] });
        contents.push({ role: "user", parts: [{ functionResponse: { id: `sk-${name}`, name: "skill", response: { output: `skill ${name} body ${"y".repeat(400)}` } } }] });
    }
    contents.push({ role: "model", parts: [{ functionCall: { id: "rd-1", name: "read", args: { path: "src/a.ts" } } }] });
    contents.push({ role: "user", parts: [{ functionResponse: { id: "rd-1", name: "read", response: { output: `file body ${"z".repeat(500)}` } } }] });
    for (let i = 0; i < 30; i++) {
        contents.push({ role: i % 2 === 0 ? "user" : "model", parts: [{ text: `tail message ${i} ${"x".repeat(500)}` }] });
    }

    const { msgs } = googleToCore({ contents });
    const core = createCore();
    // "Read" protects lowercase "read" case-insensitively (#1725) alongside "skill"
    const config = { ...defaultConfig(200_000), protectedTools: ["skill", "Read"], preserveRecentMessages: 0, preserveRecentTokens: 0 };
    const turn = core.processTurn({ messages: msgs, state: createInitialState(), config, tokenCount: 9999, renderTags: "text-only" });
    const refOf = (m: CoreMessage): string | null => refForRaw(turn.state.messageRefs, m.id);
    for (const id of ["sk-alpha", "sk-beta", "rd-1"]) {
        const call = msgs.find((m) => m.contentType === "tool-call" && m.toolCallId === id)!;
        const result = msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === id)!;
        assert.equal(refOf(call), "BLOCKED", `${id} call ref is BLOCKED`);
        assert.equal(refOf(result), "BLOCKED", `${id} result ref is BLOCKED`);
    }
    const spanEnd = msgs.find((m) => m.contentType === "text" && m.text?.startsWith("tail message 20"))!;
    const res = core.applyCompression({
        ranges: [{ startRef: "m00001", endRef: refOf(spanEnd)!, summary: "fold early history including skill and read ".repeat(3) }],
        state: turn.state,
        config,
        messages: turn.messages,
    });
    assert.equal(res.result.errors.length, 0, `no errors: ${res.result.errors.join("; ")}`);
    const covered = coveredMessageIds(res.state);
    for (const id of ["sk-alpha", "sk-beta", "rd-1"]) {
        const call = msgs.find((m) => m.contentType === "tool-call" && m.toolCallId === id)!;
        const result = msgs.find((m) => m.contentType === "tool-result" && m.toolCallId === id)!;
        assert.ok(!covered.has(call.id) && !covered.has(result.id), `${id} pair must survive`);
    }

    const turn2 = core.processTurn({ messages: msgs, state: res.state, config, tokenCount: 9999, renderTags: "text-only" });
    assert.equal(turn2.messages.filter((m) => m.contentType === "tool-call" && m.toolName === "skill").length, 2);
    assert.equal(turn2.messages.filter((m) => m.contentType === "tool-call" && m.toolName === "read").length, 1);
});
