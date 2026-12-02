import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BILI_PERSIST = "0";
process.env.XDG_STATE_HOME = mkdtempSync(join(tmpdir(), "bili-audit-redact-"));

import { createCore, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import type { BiliMessage } from "acp-kernel/wire";
import { applyCompressSettings, mergeCompress } from "../src/compress-settings.ts";
import { parseCompressSettings } from "../src/config.ts";
import { getSession } from "../src/session.ts";
import { applyRanges } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { redactSecretsInText } from "../src/secret-redact.ts";
import { applyLiveZoneIngestClean, createIngestCleanLedger } from "../src/ingest-clean.ts";
import {
    auditCompressedBlock,
    groundRelativeDates,
    sanitizeBlockSummary,
} from "../src/compress-audit.ts";

// ---------------------------------------------------------------------------
// 1. Secret Redaction unit tests
// ---------------------------------------------------------------------------

test("redactSecretsInText scrubs major credential families deterministically and is idempotent", () => {
    const fakeGh = ["ghp", "TestGitHubClassicToken0123456789abcd"].join("_");
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const raw = [
        `ANTHROPIC_API_KEY=${["sk", "ant", "api03", "TestKey0123456789ABCDEFabcdef"].join("-")}`,
        `OPENAI_API_KEY=${["sk", "proj", "TestOpenAIKey9876543210abcdefGHIJ"].join("-")}`,
        `GEMINI_API_KEY=${"AIza" + "SyTestGoogleKey1234567890abcdefGHIJ"}`,
        `GH_TOKEN=${fakeGh}`,
        `GH_PAT=${["github", "pat", "11AAABBBCCC", "0123456789abcdefABCDEF"].join("_")}`,
        `GL_PAT=${["glpat", "TestGitLabToken0123456789"].join("-")}`,
        `AWS_ACCESS_KEY_ID=${fakeAws}`,
        `SLACK_BOT=${["xoxb", "1234567890", "1234567890", "abcdefghijk"].join("-")}`,
        `STRIPE=${["sk", "live", "TestStripeKey0123456789abcdef"].join("_")}`,
        `Authorization: Bearer ${["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0In0", "FakeSignatureValue12345"].join(".")}`,
        "DATABASE_URL=postgres://appuser:RealProdPass9876!@db.internal:5432/app",
        `${"-----BEGIN"} OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n${"-----END"} OPENSSH PRIVATE KEY-----`,
    ].join("\n");

    const first = redactSecretsInText(raw);
    assert.equal(first.changed, true);
    assert.equal(first.redactedCount, 12);
    assert.ok(first.text.includes("[REDACTED:anthropic_key:…cdef]"));
    assert.ok(first.text.includes("[REDACTED:openai_key:…GHIJ]"));
    assert.ok(first.text.includes("[REDACTED:google_api_key:…GHIJ]"));
    assert.ok(first.text.includes("[REDACTED:github_token:…abcd]"));
    assert.ok(first.text.includes("[REDACTED:gitlab_token:…6789]"));
    assert.ok(first.text.includes("[REDACTED:aws_access_key:…MPLE]"));
    assert.ok(first.text.includes("[REDACTED:slack_token:…hijk]"));
    assert.ok(first.text.includes("[REDACTED:stripe_key:…cdef]"));
    assert.ok(first.text.includes("Bearer [REDACTED:bearer_jwt:…2345]"));
    assert.ok(first.text.includes("postgres://appuser:[REDACTED:url_password]@db.internal:5432/app"));
    assert.ok(first.text.includes("[REDACTED:private_key_pem]"));
    assert.ok(!first.text.includes("RealProdPass9876!"));
    assert.ok(!first.text.includes("b3BlbnNzaC1rZXktdjE"));

    // Strictly idempotent
    const second = redactSecretsInText(first.text);
    assert.equal(second.changed, false);
    assert.equal(second.redactedCount, 0);
    assert.equal(second.text, first.text);
});

test("redactSecretsInText does not corrupt placeholders, code identifiers, or malformed PEM headers", () => {
    const safe = [
        "postgres://dev:your_password@localhost:5432/dev",
        "postgres://dev:${DB_PASSWORD}@localhost:5432/dev",
        "postgres://dev:<PASSWORD>@localhost:5432/dev",
        "const sk_internal_counter = 100;",
        "-----BEGIN PRIVATE KEY-----".repeat(50) + " no closing marker",
    ].join("\n");
    const res = redactSecretsInText(safe);
    assert.equal(res.changed, false);
    assert.equal(res.redactedCount, 0);
    assert.equal(res.text, safe);
});

// ---------------------------------------------------------------------------
// 2. IngestClean + redactSecrets integration tests
// ---------------------------------------------------------------------------

test("applyLiveZoneIngestClean redacts short read_file/.env Google functionResponse and freezes replay", () => {
    const shortEnv = `AWS_KEY=${"AKIA" + "IOSFODNN7EXAMPLE"}`; // 28 chars (< minChars 1200) and shorter than redacted output
    const msg: BiliMessage = {
        id: "m_env_1",
        role: "tool",
        contentType: "tool-result",
        toolName: "read_file", // in excludeTools for noise cleaning, but MUST still redact secrets
        text: shortEnv,
        rawGoogleParts: [
            {
                functionResponse: {
                    id: "call_env",
                    name: "read_file",
                    response: { output: shortEnv },
                },
            },
        ],
    };

    // Opt-in disabled by default
    const offRes = applyLiveZoneIngestClean([msg], {
        config: { enabled: true },
        ledger: createIngestCleanLedger(),
    });
    assert.equal(offRes.cleanedCount, 0);
    assert.equal(offRes.messages[0]?.text, shortEnv);

    // Enabled: redacts even though tool is excluded from noise clean and text < minChars and output grew
    const onRes = applyLiveZoneIngestClean([msg], {
        config: { enabled: true, redactSecrets: true, minChars: 1200 },
        ledger: createIngestCleanLedger(),
    });
    assert.equal(onRes.cleanedCount, 1);
    assert.equal(onRes.redactedCount, 1);
    assert.equal(onRes.messages[0]?.text, "AWS_KEY=[REDACTED:aws_access_key:…MPLE]");
    const frResp = (onRes.messages[0]?.rawGoogleParts?.[0] as { functionResponse?: { response?: { output?: string } } })
        ?.functionResponse?.response?.output;
    assert.equal(frResp, "AWS_KEY=[REDACTED:aws_access_key:…MPLE]");

    // Deterministic replay on next turn
    const replayRes = applyLiveZoneIngestClean([msg], {
        config: { enabled: true, redactSecrets: true, minChars: 1200 },
        ledger: onRes.ledger,
    });
    assert.equal(replayRes.replayedCount, 1);
    assert.equal(replayRes.messages[0]?.text, onRes.messages[0]?.text);

    // Already-sent raw message is never retroactively modified (Prompt Cache invariant)
    const retroRes = applyLiveZoneIngestClean([msg], {
        config: { enabled: true, redactSecrets: true, minChars: 1200 },
        ledger: createIngestCleanLedger(),
        alreadySentIds: new Set(["m_env_1"]),
    });
    assert.equal(retroRes.cleanedCount, 0);
    assert.equal(retroRes.skippedAlreadySentCount, 1);
    assert.equal(retroRes.messages[0]?.text, shortEnv);
});

// ---------------------------------------------------------------------------
// 3. Relative Date Grounding tests
// ---------------------------------------------------------------------------

test("groundRelativeDates anchors ZH/EN relative dates across year boundary, skips code, and is idempotent", () => {
    const input = [
        "大前天排查过，前天复现，昨天和上个月都有回归，今天修完，明天上线，3天前留了日志。",
        "Also checked yesterday's error, last week pipeline, next month roadmap, and 2 days ago trace.",
        "Keep inline `yesterday` and fenced:\n```ts\nconst label = 'tomorrow';\n```",
    ].join("\n");

    const res = groundRelativeDates(input, "2026-01-01");
    assert.equal(res.changed, true);
    assert.ok(res.text.includes("大前天 (2025-12-29)"));
    assert.ok(res.text.includes("前天 (2025-12-30)"));
    assert.ok(res.text.includes("昨天 (2025-12-31)"));
    assert.ok(res.text.includes("上个月 (2025-12)"));
    assert.ok(res.text.includes("今天 (2026-01-01)"));
    assert.ok(res.text.includes("明天 (2026-01-02)"));
    assert.ok(res.text.includes("3天前 (2025-12-29)"));
    assert.ok(res.text.includes("yesterday's (2025-12-31)"));
    assert.ok(res.text.includes("last week (2025-12-22..2025-12-28)"));
    assert.ok(res.text.includes("next month (2026-02)"));
    assert.ok(res.text.includes("2 days ago (2025-12-30)"));
    // Code spans untouched
    assert.ok(res.text.includes("`yesterday`"));
    assert.ok(res.text.includes("const label = 'tomorrow';"));

    // Idempotent second pass
    const again = groundRelativeDates(res.text, "2026-01-01");
    assert.equal(again.changed, false);
    assert.equal(again.groundedCount, 0);
    assert.equal(again.text, res.text);
});

// ---------------------------------------------------------------------------
// 4. Compress Audit unit + stream.ts end-to-end integration tests
// ---------------------------------------------------------------------------

test("auditCompressedBlock detects missing paths, swallowed errors, hallucinated refs, and degenerate text", () => {
    const covered: CoreMessage[] = [
        { id: "c1", role: "user", contentType: "text", text: "Fix src/server/prepare-google.ts and kernel/src/ccr.ts" },
        {
            id: "c2",
            role: "tool",
            contentType: "tool-result",
            toolName: "bash",
            text:
                "FAIL tests/ccr.test.ts\nTypeError: Cannot read properties of undefined in kernel/src/ccr.ts:512\n" +
                "Checked src/server/prepare-google.ts:430 and src/batch-prune.ts:900\nCommand exited with exit code 1\n" +
                "padding ".repeat(150),
        },
    ];
    const knownRefs = new Set(["m00001", "m00002"]);

    const clean = auditCompressedBlock(
        "b1",
        "Fixed TypeError (exit code 1) in kernel/src/ccr.ts, src/server/prepare-google.ts, and src/batch-prune.ts; tests/ccr.test.ts failed at m00002.",
        covered,
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 700 },
    );
    assert.equal(clean.passed, true);
    assert.equal(clean.findings.length, 0);

    const vague = auditCompressedBlock(
        "b2",
        "Reviewed the project changes and everything was updated as requested without issues.",
        covered,
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 700 },
    );
    assert.equal(vague.passed, true); // warnings only, not critical
    assert.ok(vague.findings.some((f) => f.code === "missing_paths"));
    assert.ok(vague.findings.some((f) => f.code === "missing_error_signal"));

    const hallucinated = auditCompressedBlock(
        "b3",
        "Fixed kernel/src/ccr.ts error based on m08881, m08882, and m08883.",
        covered,
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 700 },
    );
    assert.equal(hallucinated.passed, false);
    assert.ok(hallucinated.findings.some((f) => f.code === "hallucinated_refs" && f.severity === "critical"));

    const repeated = auditCompressedBlock(
        "b4",
        Array.from({ length: 6 }, () => "Updated the file and verified output.").join("\n"),
        covered,
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 700 },
    );
    assert.equal(repeated.passed, false);
    assert.ok(repeated.findings.some((f) => f.code === "degenerate_summary" && f.severity === "critical"));

    // Non-error tool output must NOT trigger missing_error_signal even when summary has no error words
    const okCovered: CoreMessage[] = [
        { id: "o1", role: "user", contentType: "text", text: "List files in src/server/prepare-google.ts" },
        {
            id: "o2",
            role: "tool",
            contentType: "tool-result",
            toolName: "bash",
            text: "build succeeded in 1.2s\nchecked src/server/prepare-google.ts and src/ingest-clean.ts\n" + "ok ".repeat(300),
        },
    ];
    const okAudit = auditCompressedBlock(
        "b5",
        "Reviewed src/server/prepare-google.ts and src/ingest-clean.ts; build completed cleanly.",
        okCovered,
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 500 },
    );
    assert.equal(okAudit.metrics.hadSourceError, false);
    assert.equal(okAudit.findings.length, 0);
});

test("stream.ts applyRanges runs pre-commit sanitization, warn-mode audit receipts, and strict-mode blocking", () => {
    const pad = (n: number): string => String(n).padStart(5, "0");
    function buildHistory(): CoreMessage[] {
        const msgs: CoreMessage[] = [];
        for (let i = 0; i < 16; i++) {
            const isErrTool = i === 3;
            msgs.push({
                id: `h_${i}`,
                role: isErrTool ? "tool" : i % 2 === 0 ? "user" : "assistant",
                toolName: isErrTool ? "bash" : undefined,
                contentType: isErrTool ? "tool-result" : "text",
                text: isErrTool
                    ? `FAIL tests/ccr.test.ts\nerror TS2345 in src/batch-prune.ts:910 and kernel/src/ccr.ts:488\nCommand exited with exit code 1\n${"detail ".repeat(400)}`
                    : `Discussion turn ${i} referencing src/server/prepare-google.ts and src/ingest-clean.ts. ${"y".repeat(1600)}`,
            });
        }
        return msgs;
    }

    // Warn mode: sanitizes secret + relative date, commits block, appends [compress-audit] receipt
    {
        const core = createCore();
        const config = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: false },
            compressAudit: {
                enabled: true,
                mode: "warn",
                dateGrounding: true,
                redactSecrets: true,
                minSourceTokens: 100,
            },
        }) as Config;
        const session = getSession(`audit-warn-${Math.random().toString(36).slice(2)}`);
        const turn = core.processTurn({
            messages: buildHistory(),
            state: session.state,
            config,
            tokenCount: 15_000,
            renderTags: "text-only",
        });
        session.state = turn.state;
        // Seed state.tsStamps to 2026-12-01 so relative dates anchor deterministically to historical coverage time.
        const stamps: Record<string, number> = {};
        for (let i = 0; i < 16; i++) stamps[`h_${i}`] = Date.UTC(2026, 11, 1, 12, i, 0);
        session.state.tsStamps = stamps;

        const fakeGhTok = ["ghp", "TestGitHubClassicToken0123456789abcd"].join("_");
        const logs: string[] = [];
        const ctx = { core, config, messages: turn.messages, session, log: (m: string) => logs.push(m) };
        const res = applyRanges(
            parseCompressInput({
                content: [
                    {
                        startId: `m${pad(1)}`,
                        endId: `m${pad(6)}`,
                        summary:
                            `昨天确认了临时凭证 ${fakeGhTok} 并讨论了常规重构方向，准备继续推进下一步计划。`,
                        topic: "Early notes",
                    },
                ],
            }),
            ctx,
        );

        assert.equal(res.outcome, "applied");
        assert.ok(res.text.includes("[compress-audit]"), "warn mode should append audit receipt");
        assert.ok(res.text.includes("missing_paths"), "should warn on omitted file paths");
        assert.ok(res.text.includes("missing_error_signal"), "should warn on swallowed tool error");

        const created = session.state.blocks.find((b) => b.active);
        assert.ok(created, "block should be committed in warn mode");
        assert.ok(created.summary.includes("昨天 (2026-11-30)"), "relative date should be grounded to 2026-11-30 based on coverage timestamp 2026-12-01");
        assert.ok(created.summary.includes("[REDACTED:github_token:…abcd]"), "secret should be redacted before storage");
        assert.ok(!created.summary.includes("TestGitHubClassicToken"), "raw secret must not persist");
        // #1718 log hygiene: raw secret must not leak to logs
        assert.ok(logs.every((l) => !l.includes("TestGitHubClassicToken")));
    }

    // Strict mode: refuses critical hallucinated refs BEFORE mutating session.state
    {
        const core = createCore();
        const config = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ccr: { enabled: false },
            compressAudit: {
                enabled: true,
                mode: "strict",
                minSourceTokens: 100,
            },
        }) as Config;
        const session = getSession(`audit-strict-${Math.random().toString(36).slice(2)}`);
        const turn = core.processTurn({
            messages: buildHistory(),
            state: session.state,
            config,
            tokenCount: 15_000,
            renderTags: "text-only",
        });
        session.state = turn.state;

        const ctx = { core, config, messages: turn.messages, session, log: () => {} };
        const res = applyRanges(
            parseCompressInput({
                content: [
                    {
                        startId: `m${pad(1)}`,
                        endId: `m${pad(6)}`,
                        summary:
                            "Fixed error in src/batch-prune.ts and kernel/src/ccr.ts per m09991, m09992, and m09993.",
                        topic: "Bad refs",
                    },
                ],
            }),
            ctx,
        );

        assert.equal(res.outcome, "refused");
        assert.equal(res.reason, "gate:compress-audit");
        assert.ok(res.text.includes("strict summary audit failed"));
        assert.equal(session.state.blocks.length, 0, "state must stay uncommitted on strict refusal");
    }
});

// ---------------------------------------------------------------------------
// 5. Config validation & 3-level merge tests
// ---------------------------------------------------------------------------

test("parseCompressSettings validates ingestClean.redactSecrets and compressAudit strictly", () => {
    const valid = parseCompressSettings({
        ingestClean: { enabled: true, redactSecrets: true },
        compressAudit: {
            enabled: true,
            mode: "warn",
            dateGrounding: true,
            redactSecrets: true,
            minSourceTokens: 300,
            maxReportedPaths: 5,
        },
    });
    assert.ok(valid);
    assert.equal(valid.ingestClean?.redactSecrets, true);
    assert.equal(valid.compressAudit?.mode, "warn");
    assert.equal(valid.compressAudit?.maxReportedPaths, 5);

    // Three-level merge preserves sub-fields across global -> provider -> model
    const merged = mergeCompress(
        { compressAudit: { enabled: true, mode: "warn", dateGrounding: true, redactSecrets: true } },
        { compressAudit: { mode: "strict" } },
        undefined,
    );
    assert.equal(merged.compressAudit?.enabled, true);
    assert.equal(merged.compressAudit?.mode, "strict");
    assert.equal(merged.compressAudit?.dateGrounding, true);

    // Invalid inputs must be rejected
    assert.equal(parseCompressSettings({ ingestClean: { redactSecrets: "yes" } }), undefined);
    assert.equal(parseCompressSettings({ compressAudit: { mode: "block" } }), undefined);
    assert.equal(parseCompressSettings({ compressAudit: { unknownKey: true } }), undefined);
    assert.equal(parseCompressSettings({ compressAudit: { maxReportedPaths: 0 } }), undefined);
    assert.equal(parseCompressSettings({ compressAudit: { minSourceTokens: -1 } }), undefined);

    // sanitizeBlockSummary smoke check
    const s = sanitizeBlockSummary(
        `Yesterday used ${"AKIA" + "IOSFODNN7EXAMPLE"}`,
        { dateGrounding: true, redactSecrets: true },
        "2026-12-01",
    );
    assert.equal(s.groundedCount, 1);
    assert.equal(s.redactedCount, 1);
    assert.equal(s.summary, "Yesterday (2026-11-30) used [REDACTED:aws_access_key:…MPLE]");
});

test("AC-H2: url_password redaction stays inside authority and never corrupts port+@ path URLs", () => {
    const safeUrls = [
        "http://localhost:5173/src/@components/App.tsx",
        "http://localhost:3000/api/users/alice@example.com",
        "https://cdn.example.com:8443/assets/icon@2x.png",
        "http://127.0.0.1:8787/__bili/sessions?user=alice@example.com#section@1",
        "ws://localhost:9229/devtools/@inspector",
    ].join("\n");
    const safeRes = redactSecretsInText(safeUrls);
    assert.equal(safeRes.changed, false, `must not redact normal port+@ URLs, got: ${safeRes.text}`);
    assert.equal(safeRes.redactedCount, 0);
    assert.equal(safeRes.text, safeUrls);

    const secretUrls = [
        "postgres://appuser:SuperSecret987@db.internal:5432/app",
        "https://svc:RealToken123456@api.example.com:8443/v1/@me",
        "redis://user:MyRedisPass999@127.0.0.1:6379/0",
    ].join("\n");
    const secRes = redactSecretsInText(secretUrls);
    assert.equal(secRes.changed, true);
    assert.equal(secRes.redactedCount, 3);
    assert.ok(secRes.text.includes("postgres://appuser:[REDACTED:url_password]@db.internal:5432/app"));
    assert.ok(secRes.text.includes("https://svc:[REDACTED:url_password]@api.example.com:8443/v1/@me"));
    assert.ok(secRes.text.includes("redis://user:[REDACTED:url_password]@127.0.0.1:6379/0"));
    assert.ok(!secRes.text.includes("SuperSecret987"));
    assert.ok(!secRes.text.includes("RealToken123456"));
    assert.ok(!secRes.text.includes("MyRedisPass999"));
});

test("AC-H3: Chinese relative date grounding guards compound technical words and multi-digit counts", () => {
    const compounds = "检查版本周期、当前天数、线上周期、以上月份、107天前历史和3.5天前均值。";
    const cRes = groundRelativeDates(compounds, "2026-12-02");
    assert.equal(cRes.changed, false, `must not corrupt Chinese compounds, got: ${cRes.text}`);
    assert.equal(cRes.groundedCount, 0);
    assert.equal(cRes.text, compounds);

    const genuine = "前天复现过，昨天修完，上周发布，本周完成，下周上线，上个月回滚，7天前部署，14天前提交。";
    const gRes = groundRelativeDates(genuine, "2026-12-02");
    assert.equal(gRes.changed, true);
    assert.ok(gRes.text.includes("前天 (2026-11-30)"));
    assert.ok(gRes.text.includes("昨天 (2026-12-01)"));
    assert.ok(gRes.text.includes("上周 (2026-11-23..2026-11-29)"));
    assert.ok(gRes.text.includes("本周 (2026-11-30..2026-12-06)"));
    assert.ok(gRes.text.includes("下周 (2026-12-07..2026-12-13)"));
    assert.ok(gRes.text.includes("上个月 (2026-11)"));
    assert.ok(gRes.text.includes("7天前 (2026-11-25)"));
    assert.ok(gRes.text.includes("14天前 (2026-11-18)"));
    assert.equal(groundRelativeDates(gRes.text, "2026-12-02").changed, false);
});

test("AC-H4: enabling ingestClean mid-session protects already-sent history via knownRefsBefore", async () => {
    const { prepareGoogle } = await import("../src/server/prepare-google.ts");
    const { loadOptions } = await import("../src/config.ts");
    const { resolvePrompts } = await import("acp-kernel");

    const baseOpts = loadOptions({});
    const core = createCore();
    const prompts = resolvePrompts(undefined);
    const surface = {};
    const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
    const oldSecret = `OLD_AWS=${"AKIA" + "IOSFODNN7EXAMPLE"}`;
    const newSecret = `NEW_AWS=${"AKIA" + "IOSFODNN7EXAMPL2"}`;
    const req1 = {
        contents: [
            { role: "user", parts: [{ text: "turn 1" }] },
            { role: "model", parts: [{ functionCall: { id: "c1", name: "bash", args: { cmd: "env" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c1", name: "bash", response: { output: oldSecret } } }] },
        ],
        tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }],
    };
    const sid = `mid-ingest-${Math.random().toString(36).slice(2)}`;
    const session = getSession(sid);

    // Turn 1: ingestClean disabled -> oldSecret enters session.state.messageRefs as already-sent
    const cfgOff = applyCompressSettings(defaultConfig(200_000), 200_000, {
        ingestClean: { enabled: false },
        ccr: { enabled: false },
    }) as Config;
    const p1 = await prepareGoogle(
        structuredClone(req1),
        baseOpts,
        core,
        cfgOff,
        prompts,
        surface,
        () => {},
        session,
        false,
        200_000,
        "gemini-4-argon-high",
        true,
        false,
        "http://127.0.0.1:9999",
        fakeReq,
    );
    assert.ok(JSON.stringify(p1.body).includes(oldSecret), "turn 1 sends raw oldSecret");

    // Turn 2: enable ingestClean + redactSecrets mid-session, append new tool output
    const req2 = {
        ...structuredClone(req1),
        contents: [
            ...structuredClone(req1.contents),
            { role: "model", parts: [{ functionCall: { id: "c2", name: "bash", args: { cmd: "env2" } } }] },
            { role: "user", parts: [{ functionResponse: { id: "c2", name: "bash", response: { output: newSecret } } }] },
        ],
    };
    const cfgOn = applyCompressSettings(defaultConfig(200_000), 200_000, {
        ingestClean: { enabled: true, redactSecrets: true },
        ccr: { enabled: false },
    }) as Config;
    const p2 = await prepareGoogle(
        req2,
        baseOpts,
        core,
        cfgOn,
        prompts,
        surface,
        () => {},
        session,
        false,
        200_000,
        "gemini-4-argon-high",
        true,
        false,
        "http://127.0.0.1:9999",
        fakeReq,
    );
    const sent2 = JSON.stringify(p2.body);
    assert.ok(sent2.includes(oldSecret), "already-sent Turn 1 message must NOT be retroactively rewritten (preserves Prompt Cache)");
    assert.ok(!sent2.includes("IOSFODNN7EXAMPL2"), "newly arrived Turn 2 tool result must be redacted");
    assert.ok(sent2.includes("[REDACTED:aws_access_key:…MPL2]"), "Turn 2 redaction marker must be present");
});
