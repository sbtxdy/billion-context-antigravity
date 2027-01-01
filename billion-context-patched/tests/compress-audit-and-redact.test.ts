import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.BILI_PERSIST = "0";
const AUDIT_STATE_TMP = mkdtempSync(join(tmpdir(), "bili-audit-redact-"));
process.env.XDG_STATE_HOME = AUDIT_STATE_TMP;
process.on("exit", () => {
    try { rmSync(AUDIT_STATE_TMP, { recursive: true, force: true, maxRetries: 3, retryDelay: 15 }); } catch { /* best-effort */ }
});

import { createCore, defaultConfig, retrieveByRef, applyRetrieve, type Config, type CoreMessage } from "acp-kernel";
import { googleToCore, type BiliMessage } from "acp-kernel/wire";
import { applyCompressSettings, mergeCompress } from "../src/compress-settings.ts";
import { parseCompressSettings } from "../src/config.ts";
import { createSession, getSession, resetSessionCompression } from "../src/session.ts";
import { applyRanges } from "../src/stream.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { contentStoreOf, storeEffectiveCcr } from "../src/ccr-store.ts";
import { activeSanctionedRewriteIds, judgeInboundOutbound } from "../src/invariant-judge.ts";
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

test("HTTP credentials are masked in tool text, structured headers and replay without masking ordinary fields", () => {
    const basic = Buffer.from("fixture:header-only").toString("base64");
    const headers = {
        Authorization: "Bearer xyz42",
        "Proxy-Authorization": "Basic " + basic,
        Cookie: "sid=one42; csrf=two43",
        "Set-Cookie": ["sid=three44; HttpOnly", "other=four45; Secure"],
    };
    const raw = [
        "found.log:9:Authorization: Basic " + basic,
        "Cookie: a=b",
        "Cookie: sid=one42; csrf=two43",
        'Set-Cookie: sid="three44"; Secure',
        JSON.stringify({ authorization: headers.Authorization, cookie: "key=four45", keep: 42 }),
    ].join("\r\n");
    const masked = redactSecretsInText(raw);
    assert.ok(!masked.text.includes(basic));
    assert.doesNotMatch(masked.text, /xyz42|one42|two43|three44|four45/);
    assert.equal(JSON.parse(masked.text.split("\r\n").at(-1)!).keep, 42);
    assert.equal(redactSecretsInText(masked.text).changed, false);
    for (const cookie of ["sid=", 'sid="one42"; csrf=two43']) {
        const json = redactSecretsInText(JSON.stringify({ cookie, keep: true }));
        assert.deepEqual(JSON.parse(json.text), { cookie: "[REDACTED:http_cookie]", keep: true });
        const trace = redactSecretsInText(JSON.stringify({ output: "Cookie: " + cookie, keep: true }));
        assert.deepEqual(JSON.parse(trace.text), { output: "Cookie: [REDACTED:http_cookie]", keep: true });
    }
    assert.ok(redactSecretsInText("Cookie: a=b").changed);
    assert.equal(redactSecretsInText("Basic authentication required. Cookie: string; Authorization: Bearer ${TOKEN}").changed, false);

    const response = { description: headers.Authorization, headers, output: raw };
    const msg: BiliMessage = {
        id: "http1", role: "tool", contentType: "tool-result", toolName: "run_command",
        text: JSON.stringify(response), rawGoogleParts: [{ functionResponse: { name: "run_command", response } }],
    };
    const config = { enabled: true, redactSecrets: true };
    const first = applyLiveZoneIngestClean([msg], { config, ledger: createIngestCleanLedger() });
    const clean = first.messages[0]!;
    const parsed = JSON.parse(clean.text!);
    assert.equal(parsed.description, headers.Authorization);
    assert.deepEqual(clean.rawGoogleParts, [{ functionResponse: { name: "run_command", response: parsed } }]);
    assert.ok(!clean.text!.includes(basic));
    assert.doesNotMatch(JSON.stringify(parsed.headers), /xyz42|one42|two43|three44|four45/);
    const next = applyLiveZoneIngestClean([msg], { config, ledger: first.ledger });
    assert.deepEqual(next.messages, first.messages);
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

test("AC-H2b: url_password matrix scrubs @, multiple :, short/empty-user passwords and stays idempotent", () => {
    const mk = (scheme: string, user: string, pass: string, host: string) => `${scheme}://${user}:${pass}@${host}`;
    const samples = [
        mk("postgres", "svc_app", ["Sup3rS3cretP", "ssw0rd"].join("@"), "db.internal:5432/prod"),
        mk("mongodb+srv", "ops", ["a", "b", "c"].join("@"), "cluster.internal/app?retryWrites=true"),
        mk("https", "svc", ["tok", "pa", "ss"].join(":"), "api.example.com:8443/v1/@me"),
        mk("redis", "", ["MyR3d", "s"].join("!"), "127.0.0.1:6379/0"),
        mk("http", "u", "abc", "[::1]:8080/health"),
        `connect \`${mk("mysql", "admin", ["x", "y9"].join("@"), "10.0.0.5:3306/db")}\``,
    ];
    for (const url of samples) {
        const res = redactSecretsInText(url);
        assert.equal(res.changed, true, `expected redaction for ${url.slice(0, 24)}...`);
        assert.ok(res.text.includes("[REDACTED:url_password]@"), `missing tag in: ${res.text}`);
        assert.ok(!res.text.includes("ssw0rd"), `partial password leaked past '@': ${res.text}`);
        assert.ok(!res.text.includes("b@c"), `multi-@ tail leaked: ${res.text}`);
        assert.ok(!res.text.includes(":pa:ss"), `multi-colon password leaked: ${res.text}`);
        assert.ok(!res.text.includes(":abc@"), `short password leaked: ${res.text}`);
        assert.equal(redactSecretsInText(res.text).changed, false, `must be idempotent: ${res.text}`);
    }
    const nonSecret = [
        "[docs](https://example.com:8080) mailto:alice@example.com",
        "see https://example.com:8080,alice@example.com for details",
        "http://[::1]:8080/status?user=alice@example.com",
        "postgres://dev:your_password@localhost:5432/dev",
        "postgres://dev:<DB_PASS>@localhost:5432/dev",
        "postgres://dev:${DB_PASS}@localhost:5432/dev",
    ].join("\n");
    const nonRes = redactSecretsInText(nonSecret);
    assert.equal(nonRes.changed, false, `false positive redaction: ${nonRes.text}`);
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

test("AC-H2: redactSecrets holds end-to-end across CCR arrival, compress fold archival, acp_retrieve, range decompress, and nested JSON", async () => {
    const { prepareGoogle } = await import("../src/server/prepare-google.ts");
    const { loadOptions } = await import("../src/config.ts");
    const { resolvePrompts, isStoredPlaceholderText } = await import("acp-kernel");

    const baseOpts = loadOptions({});
    const prompts = resolvePrompts(undefined);
    const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;

    const secretOpenAi = ["sk", "proj", "SuperSecretKey0123456789abcdefGHIJ"].join("-");
    const secretJwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJwcm9kIn0", "RealJwtSignature987654"].join(".");
    const secretAws = "AKIA" + "IOSFODNN7EXAMPL9";
    const secretGh = ["ghp", "LiveGitHubSecretToken0123456789wxyz"].join("_");

    // Part 1: >=4000 tok bash output containing credentials -> CCR arrival preview + contentStore + acp_retrieve
    // must hold ZERO plaintext, cleanedById must NOT retain the huge archived payload, and Turn 2 stays clean.
    {
        const core = createCore();
        const ccrCfg = {
            enabled: true,
            minToolTokens: 4000,
            excludeTools: ["read_file"],
        };
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ingestClean: { enabled: true, redactSecrets: true },
            ccr: ccrCfg,
        }) as Config;
        const session = getSession(`ac-h2-ccr-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, ccrCfg);
        const longOutput = [
            `OPENAI_API_KEY=${secretOpenAi}`,
            `Authorization: Bearer ${secretJwt}`,
            ...Array.from({ length: 240 }, (_, i) => `log line ${i}: normal telemetry payload ${"x".repeat(64)}`),
        ].join("\n");
        const reqBody = {
            contents: [
                { role: "user", parts: [{ text: "run deploy diagnostics" }] },
                { role: "model", parts: [{ functionCall: { id: "c_big", name: "bash", args: { cmd: "env && cat log" } } }] },
                {
                    role: "user",
                    parts: [
                        {
                            functionResponse: {
                                id: "c_big",
                                name: "bash",
                                response: { output: longOutput, token: secretOpenAi },
                            },
                        },
                    ],
                },
                { role: "model", parts: [{ text: "received" }] },
                { role: "user", parts: [{ text: "check status" }] },
            ],
            tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }],
        };

        const p1 = await prepareGoogle(
            structuredClone(reqBody),
            baseOpts,
            core,
            cfg,
            prompts,
            {},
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

        const outbound1 = String(p1.body);
        assert.ok(!outbound1.includes("SuperSecretKey0123456789"), "CCR arrival placeholder preview must not leak OpenAI key");
        assert.ok(!outbound1.includes("RealJwtSignature987654"), "CCR arrival placeholder preview must not leak Bearer JWT");
        assert.ok(outbound1.includes("[acp-stored #"), "large output should be archived by CCR");

        const toolMsg = p1.processedMessages.find((m) => m.role === "tool");
        assert.ok(toolMsg && isStoredPlaceholderText(toolMsg.text ?? ""), "processed tool message must be a CCR placeholder");
        const toolRef = session.state.messageRefs.byRaw[toolMsg!.id]!;
        assert.ok(toolRef, "archived tool result must have a canonical ref");

        const store = contentStoreOf(session);
        const rawRetrieved = retrieveByRef(store, toolRef);
        assert.equal(rawRetrieved.ok, true);
        if (rawRetrieved.ok) {
            assert.ok(!rawRetrieved.text.includes("SuperSecretKey0123456789"), "contentStore must not contain raw OpenAI key");
            assert.ok(!rawRetrieved.text.includes("RealJwtSignature987654"), "contentStore must not contain raw JWT");
            assert.ok(rawRetrieved.text.includes("[REDACTED:openai_key:…GHIJ]"));
            assert.ok(rawRetrieved.text.includes("[REDACTED:bearer_jwt:…87654]") || rawRetrieved.text.includes("[REDACTED:bearer_jwt:…7654]"));
        }

        const retRes = applyRetrieve({ store, ref: toolRef, lineStart: 1, lineEnd: 5 });
        assert.equal(retRes.ok, true);
        assert.ok(!retRes.toolResultText.includes("SuperSecretKey0123456789"), "acp_retrieve must not leak raw OpenAI key");
        assert.ok(!retRes.toolResultText.includes("RealJwtSignature987654"), "acp_retrieve must not leak raw JWT");

        // Ledger bloat guard: CCR-archived large payload must be pruned from cleanedById while kept in seenIds
        const icLedger = session.metadata.ingestClean as { cleanedById: Record<string, string>; seenIds: string[] };
        assert.equal(Object.prototype.hasOwnProperty.call(icLedger.cleanedById, toolMsg!.id), false, "CCR-archived tool output must be pruned from ingestClean.cleanedById");
        assert.ok(icLedger.seenIds.includes(toolMsg!.id), "CCR-archived tool output id must remain in seenIds");

        // Invariant-judge must pass with zero violations against rawInboundMessages baseline
        const exit1 = googleToCore(JSON.parse(outbound1)).msgs;
        const sanctioned1 = new Set([
            ...(activeSanctionedRewriteIds(session.metadata) ?? []),
            ...(p1.sanctionedRewrittenIds ?? []),
        ]);
        const verdict1 = judgeInboundOutbound(p1.judgeBaseline ?? p1.originalMessages, exit1, {
            sanctionedRewrittenIds: sanctioned1,
        });
        assert.equal(verdict1.ok, true, `Turn 1 invariant-judge must pass cleanly: ${JSON.stringify(verdict1.violations)}`);

        // Turn 2: client resends raw payload -> originalMessages & outbound stay redacted with zero invariant violations
        const reqBody2 = {
            ...structuredClone(reqBody),
            contents: [
                ...structuredClone(reqBody.contents),
                { role: "model", parts: [{ text: "ok" }] },
                { role: "user", parts: [{ text: "next step" }] },
            ],
        };
        const p2 = await prepareGoogle(
            reqBody2,
            baseOpts,
            core,
            cfg,
            prompts,
            {},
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
        assert.ok(!String(p2.body).includes("SuperSecretKey0123456789"), "Turn 2 outbound must not leak secret");
        assert.ok(!String(p2.body).includes("RealJwtSignature987654"), "Turn 2 outbound fr.parts must not leak Bearer JWT");
        assert.ok(!JSON.stringify(p2.originalMessages).includes("SuperSecretKey0123456789"), "Turn 2 originalMessages (including rawGoogleParts) must not hold raw OpenAI key");
        assert.ok(!JSON.stringify(p2.originalMessages).includes("RealJwtSignature987654"), "Turn 2 originalMessages (including rawGoogleParts.fr.parts) must not hold raw Bearer JWT");
        assert.ok(!JSON.stringify(session.lastMessages ?? []).includes("SuperSecretKey0123456789"), "Turn 2 SQLite snapshot source (session.lastMessages) must not hold raw OpenAI key");
        assert.ok(!JSON.stringify(session.lastMessages ?? []).includes("RealJwtSignature987654"), "Turn 2 SQLite snapshot source (session.lastMessages) must not hold raw Bearer JWT");
        const parsedOut1 = JSON.parse(outbound1) as { contents: Array<{ parts?: Array<{ functionResponse?: unknown }> }> };
        const parsedOut2 = JSON.parse(String(p2.body)) as { contents: Array<{ parts?: Array<{ functionResponse?: unknown }> }> };
        const frOut1 = parsedOut1.contents.flatMap((c) => c.parts ?? []).find((p) => p.functionResponse !== undefined)?.functionResponse;
        const frOut2 = parsedOut2.contents.flatMap((c) => c.parts ?? []).find((p) => p.functionResponse !== undefined)?.functionResponse;
        assert.deepEqual(frOut2, frOut1, "Turn 2 outbound CCR functionResponse (response + fr.parts) must stay byte-identical to Turn 1");
        const exit2 = googleToCore(JSON.parse(String(p2.body))).msgs;
        const verdict2 = judgeInboundOutbound(p2.judgeBaseline ?? p2.originalMessages, exit2, {
            sanctionedRewrittenIds: new Set([
                ...(activeSanctionedRewriteIds(session.metadata) ?? []),
                ...(p2.sanctionedRewrittenIds ?? []),
            ]),
        });
        assert.equal(verdict2.ok, true, `Turn 2 invariant-judge must pass cleanly: ${JSON.stringify(verdict2.violations)}`);

        // Part 1b: CCR-archived functionResponse that ALSO carries fr.parts[].text with a secret ->
        // Turn 1 and Turn 2 outbound fr.parts stay byte-identical and leak zero plaintext to upstream or SQLite.
        const sessionParts = getSession(`ac-h2-ccr-parts-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(sessionParts, ccrCfg);
        const reqParts1 = {
            contents: [
                { role: "user", parts: [{ text: "inspect sidecar log" }] },
                { role: "model", parts: [{ functionCall: { id: "c_parts", name: "bash", args: { cmd: "cat log" } } }] },
                {
                    role: "user",
                    parts: [
                        {
                            functionResponse: {
                                id: "c_parts",
                                name: "bash",
                                response: { output: longOutput, token: secretOpenAi },
                                parts: [{ text: `Sidecar caption: Authorization: Bearer ${secretJwt}` }],
                            },
                        },
                    ],
                },
                { role: "model", parts: [{ text: "received" }] },
                { role: "user", parts: [{ text: "next" }] },
            ],
            tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }],
        };
        const pp1 = await prepareGoogle(
            structuredClone(reqParts1),
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            sessionParts,
            false,
            200_000,
            "gemini-4-argon-high",
            true,
            false,
            "http://127.0.0.1:9999",
            fakeReq,
        );
        const reqParts2 = {
            ...structuredClone(reqParts1),
            contents: [
                ...structuredClone(reqParts1.contents),
                { role: "model", parts: [{ text: "ok" }] },
                { role: "user", parts: [{ text: "follow up" }] },
            ],
        };
        const pp2 = await prepareGoogle(
            reqParts2,
            baseOpts,
            core,
            cfg,
            prompts,
            {},
            () => {},
            sessionParts,
            false,
            200_000,
            "gemini-4-argon-high",
            true,
            false,
            "http://127.0.0.1:9999",
            fakeReq,
        );
        assert.ok(!String(pp1.body).includes("RealJwtSignature987654"), "Turn 1 fr.parts[].text must redact JWT");
        assert.ok(!String(pp2.body).includes("RealJwtSignature987654"), "Turn 2 fr.parts[].text must redact JWT");
        assert.ok(!String(pp2.body).includes("SuperSecretKey0123456789"), "Turn 2 response must redact OpenAI key");
        assert.ok(!JSON.stringify(pp2.originalMessages).includes("RealJwtSignature987654"), "Turn 2 originalMessages fr.parts must not hold raw JWT");
        assert.ok(!JSON.stringify(sessionParts.lastMessages ?? []).includes("RealJwtSignature987654"), "Turn 2 SQLite snapshot must not hold raw JWT");
        assert.ok(!JSON.stringify(sessionParts.lastMessages ?? []).includes("SuperSecretKey0123456789"), "Turn 2 SQLite snapshot must not hold raw OpenAI key");
        const pFr1 = (JSON.parse(String(pp1.body)) as { contents: Array<{ parts?: Array<{ functionResponse?: unknown }> }> }).contents
            .flatMap((c) => c.parts ?? [])
            .find((p) => p.functionResponse !== undefined)?.functionResponse;
        const pFr2 = (JSON.parse(String(pp2.body)) as { contents: Array<{ parts?: Array<{ functionResponse?: unknown }> }> }).contents
            .flatMap((c) => c.parts ?? [])
            .find((p) => p.functionResponse !== undefined)?.functionResponse;
        assert.deepEqual(pFr2, pFr1, "Turn 2 outbound CCR functionResponse with fr.parts must stay byte-identical to Turn 1");
    }

    // Part 2: Short read_file .env (excluded from CCR arrival) -> Turn 1 redacts & keeps in cleanedById;
    // compress fold archival -> contentStore, blockContents, acp_retrieve, and range decompress all hold ZERO plaintext.
    {
        const core = createCore();
        const ccrCfg = { enabled: true, minToolTokens: 4000, excludeTools: ["read_file"] };
        const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
            ingestClean: { enabled: true, redactSecrets: true },
            ccr: ccrCfg,
        }) as Config;
        cfg.compress.minCompressRange = 50;
        cfg.preserveRecentMessages = 2;
        cfg.preserveRecentTokens = 200;
        const session = getSession(`ac-h2-fold-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, ccrCfg);
        const envText = `AWS_ACCESS_KEY_ID=${secretAws}\nGITHUB_TOKEN=${secretGh}\nAPP_ENV=staging`;
        const reqBody = {
            contents: [
                { role: "user", parts: [{ text: "session opening goal" }] },
                { role: "model", parts: [{ text: "acknowledged opening goal" }] },
                { role: "user", parts: [{ text: "read .env and inspect setup " + "detail ".repeat(80) }] },
                { role: "model", parts: [{ functionCall: { id: "c_env", name: "read_file", args: { Path: ".env" } } }] },
                { role: "user", parts: [{ functionResponse: { id: "c_env", name: "read_file", response: { output: envText } } }] },
                { role: "model", parts: [{ text: "Checked env config and noted staging settings. " + "notes ".repeat(100) }] },
                { role: "user", parts: [{ text: "continue with unrelated task " + "more ".repeat(80) }] },
                { role: "model", parts: [{ text: "working on it " + "more ".repeat(80) }] },
                { role: "user", parts: [{ text: "another step" }] },
                { role: "model", parts: [{ text: "another reply" }] },
                { role: "user", parts: [{ text: "latest question" }] },
            ],
            tools: [{ functionDeclarations: [{ name: "read_file", description: "read" }] }],
        };

        const p1 = await prepareGoogle(
            structuredClone(reqBody),
            baseOpts,
            core,
            cfg,
            prompts,
            {},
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
        assert.ok(!String(p1.body).includes("IOSFODNN7EXAMPL9"), "Turn 1 outbound must redact .env AWS key");
        assert.ok(!String(p1.body).includes("LiveGitHubSecretToken"), "Turn 1 outbound must redact .env GitHub token");
        const envMsg = p1.processedMessages.find((m) => m.role === "tool")!;
        assert.ok(envMsg, "env tool result present");
        const envRef = session.state.messageRefs.byRaw[envMsg.id]!;
        const icLedger = session.metadata.ingestClean as { cleanedById: Record<string, string> };
        assert.ok(Object.prototype.hasOwnProperty.call(icLedger.cleanedById, envMsg.id), "non-CCR short .env must stay in cleanedById for replay");

        const foldStartRef = session.state.messageRefs.byRaw[p1.processedMessages[2]!.id]!;
        const foldEndRef = session.state.messageRefs.byRaw[p1.processedMessages[5]!.id]!;
        const foldCtx = {
            core,
            config: cfg,
            messages: p1.processedMessages,
            compressMessages: p1.originalMessages,
            session,
            log: () => {},
        };
        const foldRes = applyRanges(
            parseCompressInput({
                content: [{
                    startId: foldStartRef,
                    endId: foldEndRef,
                    summary: "Read .env staging configuration and confirmed environment setup.",
                    topic: "Env check",
                }],
            }),
            foldCtx,
        );
        assert.equal(foldRes.outcome, "applied", `compress fold should succeed: ${foldRes.text}`);
        assert.equal(foldRes.blocksCreated, 1, `expected real fold block: ${foldRes.text}`);

        // Verify contentStore + acp_retrieve hold redacted .env (never raw secret)
        const store = contentStoreOf(session);
        const storedEnv = retrieveByRef(store, envRef);
        assert.equal(storedEnv.ok, true);
        if (storedEnv.ok) {
            assert.ok(!storedEnv.text.includes("IOSFODNN7EXAMPL9"), "fold-archived contentStore must not contain raw AWS key");
            assert.ok(!storedEnv.text.includes("LiveGitHubSecretToken"), "fold-archived contentStore must not contain raw GitHub token");
            assert.ok(storedEnv.text.includes("[REDACTED:aws_access_key:…MPL9]"));
            assert.ok(storedEnv.text.includes("[REDACTED:github_token:…wxyz]"));
        }

        // Verify range decompress returns redacted content without leaking raw secrets
        const createdBlock = session.state.blocks.find((b) => b.active)!;
        assert.ok(createdBlock);
        const cachedBlock = session.blockContents.get(createdBlock.blockId);
        assert.ok(cachedBlock && !cachedBlock.full.text.includes("IOSFODNN7EXAMPL9") && !cachedBlock.full.text.includes("LiveGitHubSecretToken"));
        const rangeRes = resolveDecompress(
            { blockId: createdBlock.blockId, startId: envRef, endId: envRef },
            foldCtx,
        );
        assert.equal(rangeRes.outcome, "success", `range decompress should succeed: ${rangeRes.text}`);
        const inj = session.pendingRetrievals.find((p) => p.injection.text?.includes(createdBlock.blockId));
        assert.ok(inj && inj.injection.text, "range decompress must queue ephemeral injection");
        assert.ok(!inj!.injection.text!.includes("IOSFODNN7EXAMPL9"), "range decompress must not leak raw AWS key");
        assert.ok(!inj!.injection.text!.includes("LiveGitHubSecretToken"), "range decompress must not leak raw GitHub token");
        assert.ok(inj!.injection.text!.includes("[REDACTED:aws_access_key:…MPL9]"));
    }

    // Part 3: Nested JSON objects/arrays + fr.parts[].text + media/signature preservation + byte-stable replay + v1 compat
    {
        const b64Img = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
        const nestedResponse = {
            ok: true,
            result: { stdout: `Authorization: Bearer ${secretJwt}` },
            content: [
                { type: "text", text: `KEY=${secretOpenAi}` },
                { type: "meta", items: [`GH=${secretGh}`, "safe-item"] },
            ],
        };
        const nestedMsg: BiliMessage = {
            id: "m_nested_1",
            role: "tool",
            contentType: "tool-result",
            toolName: "mcp_exec",
            text: JSON.stringify(nestedResponse),
            rawGoogleParts: [
                {
                    thoughtSignature: "sig_preserve_me",
                    functionResponse: {
                        id: "call_nested",
                        name: "mcp_exec",
                        response: structuredClone(nestedResponse),
                        parts: [
                            { text: `inline note AWS=${secretAws}` },
                            { inlineData: { mimeType: "image/png", data: b64Img } },
                        ] as unknown as Array<{ inlineData?: { mimeType: string; data: string } }>,
                    },
                },
            ],
        };

        const first = applyLiveZoneIngestClean([nestedMsg], {
            config: { enabled: true, redactSecrets: true, minChars: 1200 },
            ledger: createIngestCleanLedger(),
        });
        assert.equal(first.cleanedCount, 1);
        assert.equal(first.redactedCount, 4);
        const outMsg1 = first.messages[0]!;
        const serialized1 = JSON.stringify(outMsg1);
        assert.ok(!serialized1.includes("RealJwtSignature987654"), "nested result.stdout must be redacted");
        assert.ok(!serialized1.includes("SuperSecretKey0123456789"), "nested content[0].text must be redacted");
        assert.ok(!serialized1.includes("LiveGitHubSecretToken"), "deeply nested array string must be redacted");
        assert.ok(!serialized1.includes("IOSFODNN7EXAMPL9"), "fr.parts[].text must be redacted");
        assert.ok(serialized1.includes(b64Img), "fr.parts[].inlineData must remain untouched");
        assert.equal((outMsg1.rawGoogleParts?.[0] as { thoughtSignature?: string })?.thoughtSignature, "sig_preserve_me", "thoughtSignature must remain untouched");
        assert.ok(!outMsg1.text!.includes("RealJwtSignature987654") && !outMsg1.text!.includes("SuperSecretKey0123456789"), "projected m.text must reflect redacted nested JSON");

        // Turn 2 deterministic replay must be byte-identical
        const second = applyLiveZoneIngestClean([nestedMsg], {
            config: { enabled: true, redactSecrets: true, minChars: 1200 },
            ledger: first.ledger,
        });
        assert.equal(second.replayedCount, 1);
        assert.equal(JSON.stringify(second.messages[0]), serialized1, "nested JSON v2 patch replay must be byte-identical");

        // Legacy v1 patch compatibility check
        const v1Msg: BiliMessage = {
            id: "m_legacy_v1",
            role: "tool",
            contentType: "tool-result",
            toolName: "read_file",
            text: `AWS=${secretAws}`,
            rawGoogleParts: [{ functionResponse: { id: "c_v1", name: "read_file", response: { output: `AWS=${secretAws}` } } }],
        };
        const legacyLedger = {
            cleanedById: {
                m_legacy_v1: JSON.stringify({
                    __acpIngestCleanV1: "google-fr",
                    parts: { "0": { output: "AWS=[REDACTED:aws_access_key:…MPL9]" } },
                    text: "AWS=[REDACTED:aws_access_key:…MPL9]",
                }),
            },
            seenIds: ["m_legacy_v1"],
        };
        const v1Replay = applyLiveZoneIngestClean([v1Msg], {
            config: { enabled: true, redactSecrets: true },
            ledger: legacyLedger,
        });
        assert.equal(v1Replay.replayedCount, 1);
        assert.equal(v1Replay.messages[0]!.text, "AWS=[REDACTED:aws_access_key:…MPL9]");
    }
});

test("AC-H6: compress-audit compound dates, dotted Windows directories, and multi-group brace paths", () => {
    // 1. Parameterized Chinese compound date guards & N天前 prefix/suffix guards
    const guardedCases = [
        "本周报已发",
        "本周末维护",
        "本周会纪要",
        "本周刊第3期",
        "本周记汇总",
        "上周末压测",
        "上周报复盘",
        "上周会结论",
        "下周会安排",
        "下周末发布",
        "下周刊选题",
        "3天前后波动",
        "3天前内生效",
        "3天前夕回归",
        "第2天前完成",
        "第12天前检查",
    ];
    for (const phrase of guardedCases) {
        const res = groundRelativeDates(phrase, "2026-12-02");
        assert.equal(res.changed, false, `compound/guarded phrase "${phrase}" must NOT be rewritten, got: ${res.text}`);
        assert.equal(res.text, phrase);
    }
    const positiveCases: Array<[string, string]> = [
        ["本周完成修复", "本周 (2026-11-30..2026-12-06)完成修复"],
        ["上周发布新版本", "上周 (2026-11-23..2026-11-29)发布新版本"],
        ["下周上线灰度", "下周 (2026-12-07..2026-12-13)上线灰度"],
        ["3天前修复崩溃", "3天前 (2026-11-29)修复崩溃"],
        ["14天前提交基准", "14天前 (2026-11-18)提交基准"],
    ];
    for (const [input, expected] of positiveCases) {
        const res = groundRelativeDates(input, "2026-12-02");
        assert.equal(res.text, expected, `genuine relative date "${input}" should anchor`);
    }

    // 2. Parameterized dotted Windows directories vs JSON-escaped newlines
    const dottedMsgs: CoreMessage[] = [
        {
            id: "d1",
            role: "tool",
            contentType: "tool-result",
            text: [
                "src\\api.v1\\tests\\auth.ts",
                "pkg\\foo.bar\\runtime\\init.ts",
                "d:\\\\repo\\\\v2.0\\\\node\\\\index.ts",
                "src\\api.v1\\notes.md",
                "a.mjs\\nserver/b.mjs",
                "done.\\ntests/ok.ts",
                "...\\ndocs/REPO_MAP.md",
            ].join("\n") + "\n" + "pad ".repeat(800),
        },
        {
            id: "d2",
            role: "assistant",
            contentType: "text",
            text: "Touched src\\api.v1\\tests\\auth.ts, pkg\\foo.bar\\runtime\\init.ts, d:\\\\repo\\\\v2.0\\\\node\\\\index.ts, and src\\api.v1\\notes.md.",
        },
    ];
    const dottedSummary = [
        "Updated src/api.v1/tests/auth.ts, pkg/foo.bar/runtime/init.ts, v2.0/node/index.ts, src/api.v1/notes.md,",
        "server/b.mjs, tests/ok.ts, and docs/REPO_MAP.md.",
    ].join(" ");
    const dottedReport = auditCompressedBlock("b_dot", dottedSummary, dottedMsgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100 },
        sourceTokens: 4_000,
    });
    assert.equal(dottedReport.findings.filter((f) => f.code === "missing_paths").length, 0, `dotted Windows paths must extract intact: ${JSON.stringify(dottedReport.findings)}`);
    assert.ok(dottedReport.metrics.sourcePaths >= 4, `expected dotted Windows paths extracted, got ${dottedReport.metrics.sourcePaths}`);

    // Sparse summary must report real dotted paths (and NEVER phantom nserver/... or ests/...)
    const sparseDotted = auditCompressedBlock("b_dot_miss", "Reviewed several files and made adjustments without listing filenames.", dottedMsgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100, maxReportedPaths: 10 },
        sourceTokens: 4_000,
    });
    const missDetails = sparseDotted.findings.find((f) => f.code === "missing_paths")?.details ?? [];
    assert.ok(missDetails.some((p) => p.includes("src/api.v1/tests/auth.ts")), `expected intact dotted dir path in details: ${JSON.stringify(missDetails)}`);
    assert.ok(missDetails.some((p) => p.includes("pkg/foo.bar/runtime/init.ts")), `expected intact pkg/foo.bar/runtime/init.ts in details: ${JSON.stringify(missDetails)}`);
    assert.ok(
        !missDetails.some((p) => p.includes("nserver/") || p.startsWith("ests/") || p.includes("/ests/") || p.startsWith("untime/") || p.includes("/untime/") || p.includes(".../")),
        `must not emit mangled or phantom paths: ${JSON.stringify(missDetails)}`,
    );

    // 3. Multi-group Cartesian brace expansion (capped at 32)
    const braceMsgs: CoreMessage[] = [
        {
            id: "br1",
            role: "tool",
            contentType: "tool-result",
            text: [
                "src/batch-prune.ts",
                "src/batch-prune.test.ts",
                "tests/batch-prune.ts",
                "tests/batch-prune.test.ts",
            ].join("\n") + "\n" + "pad ".repeat(800),
        },
        {
            id: "br2",
            role: "assistant",
            contentType: "text",
            text: "Updated src/batch-prune.ts, src/batch-prune.test.ts, tests/batch-prune.ts, tests/batch-prune.test.ts.",
        },
    ];
    const multiBraceSummary = "Refactored `{src,tests}/batch-prune.{ts,test.ts}` with full regression coverage.";
    const braceReport = auditCompressedBlock("b_brace", multiBraceSummary, braceMsgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100 },
        sourceTokens: 3_000,
    });
    assert.equal(braceReport.findings.filter((f) => f.code === "missing_paths").length, 0, `multi-group brace expansion must match all 4 paths: ${JSON.stringify(braceReport.findings)}`);
    assert.equal(braceReport.metrics.retainedPaths, braceReport.metrics.sourcePaths);

    // Combinatorial blow-up guard: 4x4x4 = 64 candidates must stay bounded (<= 32) and strictly fast
    const t0 = performance.now();
    const bombSummary = "Checked `{a,b,c,d}/{e,f,g,h}/{i,j,k,l}.ts` and `{src,tests}/batch-prune.{ts,test.ts}`.";
    const bombReport = auditCompressedBlock("b_bomb", bombSummary, braceMsgs, {
        config: { enabled: true, mode: "warn", minSourceTokens: 100 },
        sourceTokens: 3_000,
    });
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 50, `combinatorial brace cap must keep scan fast (<50ms), took ${elapsed.toFixed(1)}ms`);
    assert.equal(bombReport.metrics.retainedPaths, bombReport.metrics.sourcePaths);

    // 4. Exhaustive matrix over ZH_DATE_COMPOUND_GUARDS (before & after), ZH_DAYS_AGO_AFTER_GUARD, English dates, and code/URL spans
    const extraGuarded = [
        "样本周期", "版本周报", "脚本周转", "基本周全", "原文周密", "本周边",
        "网上周边", "以上周转", "赶上周五", "云上周刊", "上周全",
        "留下周转", "剩下周全", "写下周报", "名下周边", "下周全",
        "以上月份", "网上月刊", "盘上月亮", "上月度", "上月薪", "上月饼", "上月费",
        "眼下月度", "私下月报", "链下月结", "下月结", "下月均",
        "当前天气", "之前天真", "提前天数", "目前天空", "眼前天才", "从前天下", "前天数", "前天窗", "前天花", "前天台",
        "最后天台", "然后天气", "背后天窗", "幕后天才", "延后天数", "后天数", "后天性", "后天地",
        "说明天数", "表明天才", "证明天气", "透明天井", "高明天下", "开明天地", "黎明天空", "明天数",
        "古今天下", "至今天气", "迄今天气", "今天数",
        "9天前后波动", "14天前内生效", "20天前夕回归", "第1天前完成", "第90天前归档",
    ];
    for (const phrase of extraGuarded) {
        const res = groundRelativeDates(phrase, "2026-12-02");
        assert.equal(res.changed, false, `extended guard phrase "${phrase}" must stay unmodified, got: ${res.text}`);
        assert.equal(res.text, phrase);
    }

    const extraPositive: Array<[string, string]> = [
        ["大前天发现，今日修完，明日发布，后天回归，上月总结，下月计划。",
            "大前天 (2026-11-29)发现，今日 (2026-12-02)修完，明日 (2026-12-03)发布，后天 (2026-12-04)回归，上月 (2026-11)总结，下月 (2027-01)计划。"],
        ["Yesterday's deploy failed; today we rolled back, tomorrow we retry last week's test for next month.",
            "Yesterday's (2026-12-01) deploy failed; today (2026-12-02) we rolled back, tomorrow (2026-12-03) we retry last week (2026-11-23..2026-11-29)'s test for next month (2027-01)."],
        ["Check `yesterday` and https://example.com/today/yesterday before 2 days ago fixes.",
            "Check `yesterday` and https://example.com/today/yesterday before 2 days ago (2026-11-30) fixes."],
    ];
    for (const [input, expected] of extraPositive) {
        const res = groundRelativeDates(input, "2026-12-02");
        assert.equal(res.text, expected);
        assert.equal(groundRelativeDates(res.text, "2026-12-02").changed, false, `must be idempotent: ${res.text}`);
    }
});

test("AC-R2-4 ingestClean Antigravity tool exclusion matrix preserves code/CRLF/repeated lines while still cleaning run_command and redacting secrets", () => {
    const repeatedCode =
        "const row = 0;\r\n".repeat(40) +
        "\r\n\r\n\r\n\r\n" +
        "export const padding = '" +
        "x".repeat(1200) +
        "';\r\n";

    const excludedTools = [
        "mcp_agyrs_agyrs_apply_edits",
        "mcp_agyrs_agyrs_batch_search",
        "mcp_fs_read_file",
        "replace_file_content",
        "multi_replace_file_content",
        "write_to_file",
        "grep_search",
        "find_by_name",
    ];

    // 1. All Antigravity code/edit/search tools and single-underscore MCP tools preserve CRLF + repeated lines verbatim
    for (const toolName of excludedTools) {
        const msg: BiliMessage = {
            id: `m_excl_${toolName}`,
            role: "tool",
            contentType: "tool-result",
            toolName,
            text: repeatedCode,
            rawGoogleParts: [
                {
                    functionResponse: {
                        id: `call_${toolName}`,
                        name: toolName,
                        response: { output: repeatedCode },
                    },
                },
            ],
        };
        const res = applyLiveZoneIngestClean([msg], {
            config: { enabled: true, redactSecrets: true },
            ledger: createIngestCleanLedger(),
        });
        assert.equal(res.cleanedCount, 0, `${toolName}: code/CRLF/repeated lines must NOT be rewritten by ingestClean`);
        assert.equal(res.messages[0]?.text, repeatedCode, `${toolName}: text must stay byte-identical`);
    }

    // 2. Command execution tools (run_command, bash, mcp_agyrs_agyrs_exec) still clean ANSI/CRLF/repeated lines normally
    for (const cmdTool of ["run_command", "bash", "mcp_agyrs_agyrs_exec"]) {
        const noisy =
            "\x1b[32mCompiling...\x1b[0m\r\n" +
            "progress 10%\rprogress 50%\rprogress 100%\r\n" +
            "waiting for worker...\r\n".repeat(30) +
            "done " +
            "ok ".repeat(400);
        const cmdMsg: BiliMessage = {
            id: `m_cmd_${cmdTool}`,
            role: "tool",
            contentType: "tool-result",
            toolName: cmdTool,
            text: noisy,
            rawGoogleParts: [
                {
                    functionResponse: {
                        id: `call_${cmdTool}`,
                        name: cmdTool,
                        response: { output: noisy },
                    },
                },
            ],
        };
        const res = applyLiveZoneIngestClean([cmdMsg], {
            config: { enabled: true, redactSecrets: true },
            ledger: createIngestCleanLedger(),
        });
        assert.equal(res.cleanedCount, 1, `${cmdTool}: command output noise must still be cleaned`);
        assert.ok(res.messages[0]!.text!.includes("... [repeated 29 more times]"), `${cmdTool}: repeated lines folded`);
        assert.ok(!res.messages[0]!.text!.includes("\x1b["), `${cmdTool}: ANSI stripped`);
    }

    // 3. Excluded Antigravity tools MUST still redact secrets when redactSecrets=true while preserving CRLF/repeated lines
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const secretCode = `const key = "${fakeAws}";\r\n` + repeatedCode;
    for (const toolName of ["mcp_agyrs_agyrs_apply_edits", "mcp_agyrs_agyrs_batch_search", "replace_file_content", "grep_search"]) {
        const msg: BiliMessage = {
            id: `m_sec_${toolName}`,
            role: "tool",
            contentType: "tool-result",
            toolName,
            text: secretCode,
            rawGoogleParts: [
                {
                    functionResponse: {
                        id: `call_sec_${toolName}`,
                        name: toolName,
                        response: { output: secretCode },
                    },
                },
            ],
        };
        const res = applyLiveZoneIngestClean([msg], {
            config: { enabled: true, redactSecrets: true },
            ledger: createIngestCleanLedger(),
        });
        assert.equal(res.cleanedCount, 1, `${toolName}: must still trigger redaction`);
        assert.equal(res.redactedCount, 1, `${toolName}: must count redacted secret`);
        assert.ok(!res.messages[0]!.text!.includes("IOSFODNN7EXAMPLE"), `${toolName}: raw secret must be scrubbed`);
        assert.ok(res.messages[0]!.text!.includes("[REDACTED:aws_access_key:…MPLE]"), `${toolName}: redaction placeholder emitted`);
        assert.ok(res.messages[0]!.text!.includes("const row = 0;\r\nconst row = 0;\r\n"), `${toolName}: CRLF and repeated code lines must remain intact during secret redaction`);
    }
});

test("AC-R2-4 groundRelativeDates protects bare http(s)/ftp/file URLs while grounding surrounding EN/ZH relative dates", () => {
    const input = [
        "Checked https://ci.example.com/today/build and http://example.com/yesterday?q=1 yesterday.",
        "Also reviewed file:///d:/today/log.txt and ftp://files.example.com/tomorrow/drop.tar.gz today.",
        "Markdown link [build](https://ci.example.com/today/build) failed yesterday; 查看 https://ci.example.com/today/build，昨天修好了。",
    ].join("\n");

    const res = groundRelativeDates(input, "2026-12-02");
    assert.equal(res.changed, true);
    // All bare URLs remain strictly intact (no date annotation injected inside URLs)
    assert.ok(res.text.includes("https://ci.example.com/today/build and"), `https URL corrupted: ${res.text}`);
    assert.ok(res.text.includes("http://example.com/yesterday?q=1 yesterday (2026-12-01)."), `http URL or trailing yesterday wrong: ${res.text}`);
    assert.ok(res.text.includes("file:///d:/today/log.txt and"), `file URL corrupted: ${res.text}`);
    assert.ok(res.text.includes("ftp://files.example.com/tomorrow/drop.tar.gz today (2026-12-02)."), `ftp URL or trailing today wrong: ${res.text}`);
    assert.ok(res.text.includes("[build](https://ci.example.com/today/build) failed yesterday (2026-12-01);"), `markdown URL corrupted: ${res.text}`);
    assert.ok(res.text.includes("查看 https://ci.example.com/today/build，昨天 (2026-12-01)修好了。"), `CJK-punctuated URL or trailing 昨天 wrong: ${res.text}`);

    // Strictly idempotent on second pass
    const again = groundRelativeDates(res.text, "2026-12-02");
    assert.equal(again.changed, false);
    assert.equal(again.groundedCount, 0);
    assert.equal(again.text, res.text);
});

test("AC-R3-H2: resetSessionCompression and applyPreTurnRewriteRebase clear ingestClean/incomingImageIndex and re-redact CCR-archived secrets across generations", async () => {
    const { prepareGoogle } = await import("../src/server/prepare-google.ts");
    const { loadOptions } = await import("../src/config.ts");
    const { resolvePrompts, isStoredPlaceholderText } = await import("acp-kernel");

    // Part A: resetSessionCompression unit contract clears ingestClean ledger and incomingImageIndex
    {
        const s = createSession(`ac-r3-h2-reset-${Math.random().toString(36).slice(2)}`);
        s.metadata.ingestClean = {
            version: 2,
            seenIds: ["old-id-1"],
            cleanedById: { "old-id-1": { version: 2, text: "cleaned" } },
        };
        s.incomingImageIndex = new Map([
            ["m00003", [{ mediaType: "image/png", bytes: 2048, width: 100, height: 100, path: "stale-gen.png" }]],
        ]);
        resetSessionCompression(s);
        assert.equal(s.metadata.ingestClean, undefined, "resetSessionCompression must delete session.metadata.ingestClean");
        assert.equal(s.incomingImageIndex, undefined, "resetSessionCompression must clear session.incomingImageIndex");
    }

    // Part B & C: End-to-end prepareGoogle across applyPreTurnRewriteRebase (retained-tail & same-hash re-entry)
    // and explicit resetSessionCompression re-entry with CCR-archived secret tool output (whose cleanedById
    // was pruned on Turn 1) + short .env secret + stale incomingImageIndex.
    const baseOpts = loadOptions({});
    const prompts = resolvePrompts(undefined);
    const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
    const secretOpenAi = ["sk", "proj", "RebaseSecretKey0123456789abcdefWXYZ"].join("-");
    const secretAws = "AKIA" + "REBASESECRET9999";
    const secretEnvGh = ["ghp", "RebaseEnvGitHubToken0123456789abcd"].join("_");

    const longSecretOutput = [
        `OPENAI_API_KEY=${secretOpenAi}`,
        `AWS_ACCESS_KEY_ID=${secretAws}`,
        ...Array.from({ length: 240 }, (_, i) => `deploy log ${i}: telemetry entry ${"k".repeat(64)}`),
    ].join("\n");
    const shortEnvOutput = `GITHUB_TOKEN=${secretEnvGh}\nNODE_ENV=production\n`;

    const ccrCfg = { enabled: true, minToolTokens: 4_000, excludeTools: ["read_file"] };
    const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {
        ingestClean: { enabled: true, redactSecrets: true },
        ccr: ccrCfg,
    }) as Config;
    cfg.preserveRecentMessages = 2;
    cfg.preserveRecentTokens = 200;

    const assertZeroSecretLeak = (
        label: string,
        prep: Awaited<ReturnType<typeof prepareGoogle>>,
        session: ReturnType<typeof getSession>,
    ) => {
        const bodyStr = String(prep.body);
        const origStr = JSON.stringify(prep.originalMessages);
        const lastMsgsStr = JSON.stringify(session.lastMessages ?? []);
        const ingestMetaStr = JSON.stringify(session.metadata.ingestClean ?? {});
        const ccrEntries = Object.values(contentStoreOf(session)?.byRef ?? {});
        const ccrStr = JSON.stringify(ccrEntries);
        for (const [surfaceName, blob] of [
            ["outbound body", bodyStr],
            ["originalMessages", origStr],
            ["session.lastMessages", lastMsgsStr],
            ["metadata.ingestClean", ingestMetaStr],
            ["contentStore", ccrStr],
        ] as const) {
            assert.equal(blob.includes("RebaseSecretKey0123456789"), false, `${label}: ${surfaceName} leaked raw OpenAI key`);
            assert.equal(blob.includes("REBASESECRET9999"), false, `${label}: ${surfaceName} leaked raw AWS key`);
            assert.equal(blob.includes("RebaseEnvGitHubToken0123456789"), false, `${label}: ${surfaceName} leaked raw GitHub token`);
        }
    };

    for (const variant of ["retained-tail-rebase", "same-hash-reentry-after-rebase"] as const) {
        const core = createCore();
        const session = getSession(`ac-r3-h2-${variant}-${Math.random().toString(36).slice(2)}`);
        storeEffectiveCcr(session, ccrCfg);

        // Turn 1: >= 24 messages so knownBefore >= REWRITE_MIN_KNOWN_REFS (20).
        // Put CCR-archived large bash output (with secrets) and short .env read near tail.
        const earlyTurns: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
        for (let i = 0; i < 10; i++) {
            earlyTurns.push(
                { role: "user", parts: [{ text: `old gen user turn ${i} (${variant}) ` + "u".repeat(800) }] },
                { role: "model", parts: [{ text: `old gen model turn ${i} (${variant}) ` + "m".repeat(800) }] },
            );
        }
        const secretBashCall = { role: "model", parts: [{ functionCall: { id: "c_sec_bash", name: "bash", args: { cmd: "env && cat deploy.log" } } }] };
        const secretBashResp = {
            role: "user",
            parts: [{ functionResponse: { id: "c_sec_bash", name: "bash", response: { output: longSecretOutput } } }],
        };
        const secretEnvCall = { role: "model", parts: [{ functionCall: { id: "c_sec_env", name: "read_file", args: { Path: ".env" } } }] };
        const secretEnvResp = {
            role: "user",
            parts: [{ functionResponse: { id: "c_sec_env", name: "read_file", response: { output: shortEnvOutput } } }],
        };
        const survivingAck = { role: "model", parts: [{ text: "old gen surviving anchor ack" }] };
        const survivingPrompt = { role: "user", parts: [{ text: "old gen continue" }] };
        const turn1Body = {
            contents: [
                ...earlyTurns,
                secretBashCall,
                secretBashResp,
                secretEnvCall,
                secretEnvResp,
                survivingAck,
                survivingPrompt,
            ],
            tools: [{ functionDeclarations: [{ name: "bash", description: "run" }, { name: "read_file", description: "read" }] }],
        };

        const p1 = await prepareGoogle(
            structuredClone(turn1Body),
            baseOpts,
            core,
            cfg,
            prompts,
            {},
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
        assertZeroSecretLeak(`${variant}/turn1`, p1, session);

        // Verify precondition: the large secret bash output was CCR-archived and pruned from cleanedById (kept only in seenIds).
        const bashMsg1 = p1.processedMessages.find((m) => m.role === "tool" && m.toolName === "bash");
        assert.ok(bashMsg1 && isStoredPlaceholderText(bashMsg1.text ?? ""), `${variant}: Turn 1 bash output must be CCR-archived`);
        const icLedger1 = session.metadata.ingestClean as { seenIds: string[]; cleanedById: Record<string, unknown> };
        assert.ok(icLedger1.seenIds.includes(bashMsg1.id), `${variant}: Turn 1 seenIds must record bash msg id`);
        assert.equal(
            Object.prototype.hasOwnProperty.call(icLedger1.cleanedById, bashMsg1.id),
            false,
            `${variant}: precondition — CCR-archived bash msg must be pruned from cleanedById`,
        );

        // Seed stale incomingImageIndex + create active compression block over early turns so Turn 2 triggers applyPreTurnRewriteRebase.
        session.incomingImageIndex = new Map([
            ["m00001", [{ mediaType: "image/png", bytes: 4096, width: 320, height: 240, path: "old-gen-ghost.png" }]],
        ]);
        const foldStart = session.state.messageRefs.byRaw[p1.originalMessages[2]!.id]!;
        const foldEnd = session.state.messageRefs.byRaw[p1.originalMessages[11]!.id]!;
        const foldRes = applyRanges(
            parseCompressInput({
                content: [{
                    startId: foldStart,
                    endId: foldEnd,
                    topic: "Old gen work",
                    summary: "Early generation discussion covering prior diagnostic runs before client history rewrite triggered rebase.",
                }],
            }),
            {
                core,
                config: cfg,
                messages: p1.processedMessages,
                compressMessages: p1.originalMessages,
                session,
                log: () => {},
            },
        );
        assert.equal(foldRes.outcome, "applied", `${variant}: active block setup must succeed: ${foldRes.text}`);
        assert.equal(foldRes.blocksCreated, 1, `${variant}: active block must be created: ${foldRes.text}`);
        assert.equal(session.state.blocks.some((b) => b.active), true);

        const rewrittenPrefix: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
            { role: "user", parts: [{ text: "native compaction summary #1" }] },
            { role: "model", parts: [{ text: "acknowledged #1" }] },
            { role: "user", parts: [{ text: "fresh work #2" }] },
            { role: "model", parts: [{ text: "fresh reply #2" }] },
            { role: "user", parts: [{ text: "fresh work #3" }] },
            { role: "model", parts: [{ text: "fresh reply #3" }] },
            { role: "user", parts: [{ text: "fresh work #4" }] },
            { role: "model", parts: [{ text: "fresh reply #4" }] },
        ];

        let verifyPrep: Awaited<ReturnType<typeof prepareGoogle>>;
        let secretTailBody: {
            contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
            tools: Array<{ functionDeclarations: Array<{ name: string; description: string }> }>;
        };

        if (variant === "retained-tail-rebase") {
            // Turn 2: Client rewrites history while directly retaining the exact old-gen secret bash + .env messages in the tail.
            secretTailBody = {
                contents: [
                    ...rewrittenPrefix,
                    structuredClone(secretBashCall),
                    structuredClone(secretBashResp),
                    structuredClone(secretEnvCall),
                    structuredClone(secretEnvResp),
                    { role: "model", parts: [{ text: "post-rebase ack" }] },
                    { role: "user", parts: [{ text: "post-rebase next" }] },
                ],
                tools: [{ functionDeclarations: [{ name: "bash", description: "run" }, { name: "read_file", description: "read" }] }],
            };
            verifyPrep = await prepareGoogle(
                structuredClone(secretTailBody),
                baseOpts,
                core,
                cfg,
                prompts,
                {},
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
        } else {
            // Turn 2: Client rewrites history keeping only benign surviving anchor -> triggers rebase and wipes ingestClean/incomingImageIndex.
            const cleanRebaseBody = {
                contents: [
                    ...rewrittenPrefix,
                    structuredClone(survivingAck),
                    structuredClone(survivingPrompt),
                    { role: "model", parts: [{ text: "clean post-rebase ack" }] },
                    { role: "user", parts: [{ text: "re-run deploy check" }] },
                ],
                tools: [{ functionDeclarations: [{ name: "bash", description: "run" }, { name: "read_file", description: "read" }] }],
            };
            const pRebase = await prepareGoogle(
                structuredClone(cleanRebaseBody),
                baseOpts,
                core,
                cfg,
                prompts,
                {},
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
            assertZeroSecretLeak(`${variant}/turn2-clean-rebase`, pRebase, session);
            assert.equal(session.incomingImageIndex, undefined, `${variant}: rebase must clear stale incomingImageIndex`);

            // Turn 3: Identical-hash old-gen secret bash + .env messages re-enter in the new generation.
            secretTailBody = {
                contents: [
                    ...cleanRebaseBody.contents,
                    structuredClone(secretBashCall),
                    structuredClone(secretBashResp),
                    structuredClone(secretEnvCall),
                    structuredClone(secretEnvResp),
                    { role: "model", parts: [{ text: "post-reentry ack" }] },
                    { role: "user", parts: [{ text: "post-reentry next" }] },
                ],
                tools: [{ functionDeclarations: [{ name: "bash", description: "run" }, { name: "read_file", description: "read" }] }],
            };
            verifyPrep = await prepareGoogle(
                structuredClone(secretTailBody),
                baseOpts,
                core,
                cfg,
                prompts,
                {},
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
        }

        const boundary = session.metadata.compactionBoundary as { preTurnRebase?: boolean } | undefined;
        assert.equal(boundary?.preTurnRebase, true, `${variant}: Turn 2 must trigger applyPreTurnRewriteRebase`);
        assert.equal(session.incomingImageIndex, undefined, `${variant}: rebase must clear stale incomingImageIndex`);
        assertZeroSecretLeak(`${variant}/post-rebase-verify`, verifyPrep, session);

        const bashMsg2 = verifyPrep.processedMessages.find((m) => m.role === "tool" && m.toolName === "bash");
        assert.ok(bashMsg2 && isStoredPlaceholderText(bashMsg2.text ?? ""), `${variant}: post-rebase bash output must be re-archived into fresh contentStore`);
        const newBashRef = session.state.messageRefs.byRaw[bashMsg2.id]!;
        const retrieved2 = retrieveByRef(contentStoreOf(session)!, newBashRef);
        assert.equal(retrieved2.ok, true);
        if (retrieved2.ok) {
            assert.ok(retrieved2.text.includes("[REDACTED:openai_key:"), `${variant}: fresh contentStore must contain redacted OpenAI marker`);
            assert.ok(retrieved2.text.includes("[REDACTED:aws_access_key:"), `${variant}: fresh contentStore must contain redacted AWS marker`);
            assert.equal(retrieved2.text.includes("RebaseSecretKey0123456789"), false);
            assert.equal(retrieved2.text.includes("REBASESECRET9999"), false);
        }
        assert.ok(String(verifyPrep.body).includes("[REDACTED:github_token:"), `${variant}: retained short .env secret must be re-redacted post-rebase`);

        // Part C (on retained-tail-rebase session): explicit resetSessionCompression + identical-hash re-entry
        if (variant === "retained-tail-rebase") {
            session.incomingImageIndex = new Map([
                [newBashRef, [{ mediaType: "image/png", bytes: 1024, width: 64, height: 64, path: "gen2-ghost.png" }]],
            ]);
            resetSessionCompression(session);
            assert.equal(session.metadata.ingestClean, undefined);
            assert.equal(session.incomingImageIndex, undefined);

            const p3 = await prepareGoogle(
                structuredClone(secretTailBody),
                baseOpts,
                core,
                cfg,
                prompts,
                {},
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
            assertZeroSecretLeak("explicit-reset-reentry/turn3", p3, session);
            assert.ok(String(p3.body).includes("[REDACTED:github_token:"), "same-hash re-entry after resetSessionCompression must re-redact short .env");

            // Turn 4 deterministic replay after re-entry must stay byte-identical and leak zero secrets
            const p4 = await prepareGoogle(
                structuredClone(secretTailBody),
                baseOpts,
                core,
                cfg,
                prompts,
                {},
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
            assertZeroSecretLeak("explicit-reset-reentry/turn4-replay", p4, session);
            assert.equal(p4.body, p3.body, "post-rebase Turn 4 replay must remain byte-identical for Prompt Cache stability");
        }
    }
});

test("ingestClean prunes folded & absent cleanedById payloads while keeping zero-leak secret redaction on decompress re-entry", () => {
    const fakeToken = "ghp_" + "AbCdEf0123456789GhIjKlMnOpQrStUvWxYz";
    const noiseBody = Array.from({ length: 40 }, () => "repeated noisy log line for ingest clean pruning test").join("\n");
    const mkTool = (id: string, text: string): BiliMessage => ({
        id,
        role: "tool",
        contentType: "tool-result",
        toolName: "run_command",
        text,
        rawGoogleParts: [{ functionResponse: { id: `call_${id}`, name: "run_command", response: { output: text } } }],
    });
    const mNoise = mkTool("m_noise", noiseBody);
    const mSecret = mkTool("m_secret", `token=${fakeToken}\n${noiseBody}`);
    const mLive = mkTool("m_live", noiseBody);
    const cfg = { enabled: true, redactSecrets: true };

    // Turn 1: all 3 tool outputs are live and cleaned/redacted into cleanedById
    const t1 = applyLiveZoneIngestClean([mNoise, mSecret, mLive], { config: cfg, ledger: createIngestCleanLedger() });
    assert.equal(Object.keys(t1.ledger.cleanedById).length, 3);
    assert.deepEqual(t1.ledger.redactedIds, ["m_secret"]);
    assert.ok(!t1.messages[1]!.text!.includes(fakeToken));

    // Turn 2: m_secret is folded (coveredIds), m_noise vanished from client history (pruneAbsent), m_live stays live
    const t2 = applyLiveZoneIngestClean([mSecret, mLive], {
        config: cfg,
        ledger: t1.ledger,
        alreadySentIds: new Set(["m_noise", "m_secret", "m_live"]),
        coveredIds: new Set(["m_secret"]),
        pruneAbsent: true,
    });
    assert.deepEqual(Object.keys(t2.ledger.cleanedById), ["m_live"], "folded and absent entries must be pruned from cleanedById");
    assert.deepEqual(t2.ledger.redactedIds, ["m_secret"], "compact redactedId handle must survive pruning");
    assert.equal(t2.replayedCount, 1, "m_live must still replay byte-identically");
    assert.equal(t2.messages[1]!.text, t1.messages[2]!.text);

    // Turn 3: block covering m_secret is decompressed -> m_secret leaves coveredIds and re-enters live zone
    const t3 = applyLiveZoneIngestClean([mSecret, mLive], {
        config: cfg,
        ledger: t2.ledger,
        alreadySentIds: new Set(["m_secret", "m_live"]),
        coveredIds: new Set(),
        pruneAbsent: true,
    });
    assert.ok(!t3.messages[0]!.text!.includes(fakeToken), "decompressed secret tool output MUST re-redact with zero plaintext leak");
    assert.ok(t3.messages[0]!.text!.includes("[REDACTED:github_token:"), "redaction placeholder must be re-applied");
    assert.ok(Object.prototype.hasOwnProperty.call(t3.ledger.cleanedById, "m_secret"), "re-redacted live message re-enters cleanedById for subsequent cache-stable replay");

    // Legacy ledger compatibility: a pre-redactedIds ledger carrying [REDACTED:...] in cleanedById still captures redactedIds on fold-prune
    const legacyLedger = { cleanedById: { m_secret: t1.ledger.cleanedById["m_secret"]! }, seenIds: ["m_secret"] };
    const tLegacyPruned = applyLiveZoneIngestClean([mSecret], {
        config: cfg,
        ledger: legacyLedger,
        alreadySentIds: new Set(["m_secret"]),
        coveredIds: new Set(["m_secret"]),
        pruneAbsent: true,
    });
    assert.equal(Object.keys(tLegacyPruned.ledger.cleanedById).length, 0);
    assert.deepEqual(tLegacyPruned.ledger.redactedIds, ["m_secret"]);
    const tLegacyDecomp = applyLiveZoneIngestClean([mSecret], {
        config: cfg,
        ledger: tLegacyPruned.ledger,
        alreadySentIds: new Set(["m_secret"]),
    });
    assert.ok(!tLegacyDecomp.messages[0]!.text!.includes(fakeToken), "legacy pruned secret entry must still re-redact on decompress");
});

test("ingestClean stores compact deterministic reclean recipe for >4KB payloads and replays byte-identically across config changes", () => {
    const fakeToken = "ghp_" + "ZxCvBnMaSdFgHjKlQwErTyUiOp1234567890";
    const largeGoogleBody = `const secret = "${fakeToken}";\n` + "const line = 'source payload content for large file';\n".repeat(900); // ~48KB
    const largePlainBody = `secret=${fakeToken}\n` + Array.from({ length: 120 }, (_, i) => `unique log line ${i} ${"x".repeat(40)}`).join("\n");
    const absorbTail = "\n\n[ACP absorb] This tool result (12000 tok) can be absorbed.";
    const googleMsg: BiliMessage = {
        id: "m_big_google",
        role: "tool",
        contentType: "tool-result",
        toolName: "read_file",
        text: `${largeGoogleBody}${absorbTail}`,
        rawGoogleParts: [{ functionResponse: { id: "call_big_g", name: "read_file", response: { output: largeGoogleBody } } }],
    };
    const plainMsg: BiliMessage = {
        id: "m_big_plain",
        role: "tool",
        contentType: "tool-result",
        toolName: "run_command",
        text: largePlainBody,
    };

    const t1 = applyLiveZoneIngestClean([googleMsg, plainMsg], {
        config: { enabled: true, redactSecrets: true, minChars: 1200, repeatLineThreshold: 4 },
        ledger: createIngestCleanLedger(),
    });
    assert.equal(t1.cleanedCount, 2);
    assert.ok(!t1.messages[0]!.text!.includes(fakeToken));
    assert.ok(!t1.messages[1]!.text!.includes(fakeToken));
    assert.ok(t1.messages[0]!.text!.endsWith(absorbTail), "Turn-1 Google output preserves trailing absorb prompt");

    const storedGoogle = t1.ledger.cleanedById["m_big_google"]!;
    const storedPlain = t1.ledger.cleanedById["m_big_plain"]!;
    assert.ok(storedGoogle.length < 300, `large Google cleanedById must be compact recipe (<300B), got ${storedGoogle.length}B`);
    assert.ok(storedPlain.length < 300, `large plain cleanedById must be compact recipe (<300B), got ${storedPlain.length}B`);
    assert.ok(storedGoogle.includes("__acpIngestCleanRecleanV1"));
    assert.ok(storedPlain.includes("__acpIngestCleanRecleanV1"));

    // Turn 2: config knobs change drastically (even redactSecrets: false & higher thresholds),
    // yet replay MUST reproduce Turn 1's exact bytes for Prompt Cache stability!
    const t2 = applyLiveZoneIngestClean([googleMsg, plainMsg], {
        config: { enabled: true, redactSecrets: false, minChars: 999_999, repeatLineThreshold: 99 },
        ledger: t1.ledger,
        alreadySentIds: new Set(["m_big_google", "m_big_plain"]),
    });
    assert.equal(t2.replayedCount, 2);
    assert.equal(t2.messages[0]!.text, t1.messages[0]!.text, "Google recipe replay must be byte-identical to Turn 1");
    assert.deepEqual(t2.messages[0]!.rawGoogleParts, t1.messages[0]!.rawGoogleParts, "Google rawGoogleParts replay must be byte-identical to Turn 1");
    assert.equal(t2.messages[1]!.text, t1.messages[1]!.text, "Plain recipe replay must be byte-identical to Turn 1");

    // Pruning a recipe entry even without redactedIds still captures redactedIds via recipe.redacted
    const strippedLedger = { cleanedById: { m_big_google: storedGoogle }, seenIds: ["m_big_google"] };
    const tPruned = applyLiveZoneIngestClean([googleMsg], {
        config: { enabled: true, redactSecrets: true },
        ledger: strippedLedger,
        alreadySentIds: new Set(["m_big_google"]),
        coveredIds: new Set(["m_big_google"]),
    });
    assert.equal(Object.keys(tPruned.ledger.cleanedById).length, 0);
    assert.deepEqual(tPruned.ledger.redactedIds, ["m_big_google"]);

    // Second-pass idempotence (same-turn refreshFolded / CCR archive passing already-cleaned messages):
    // 1) Distinct URL passwords that collapse to identical [REDACTED:url_password] lines must NOT re-fold on pass 2.
    const urlSecretLines = Array.from(
        { length: 20 },
        (_, i) => `connect postgres://admin:SuperSecretPass_${i}_xyz@db.internal:5432/prod`,
    ).join("\n") + "\n" + "padding line ".repeat(400);
    const urlMsg: BiliMessage = {
        id: "m_url_pass2",
        role: "tool",
        contentType: "tool-result",
        toolName: "run_command",
        text: urlSecretLines,
        rawGoogleParts: [{ functionResponse: { id: "call_url_p2", name: "run_command", response: { output: urlSecretLines } } }],
    };
    const p1Url = applyLiveZoneIngestClean([urlMsg], {
        config: { enabled: true, redactSecrets: true, minChars: 1200, repeatLineThreshold: 4 },
        ledger: createIngestCleanLedger(),
    });
    const p2Url = applyLiveZoneIngestClean(p1Url.messages, {
        config: { enabled: true, redactSecrets: true, minChars: 1200, repeatLineThreshold: 4 },
        ledger: p1Url.ledger,
        alreadySentIds: new Set(["m_url_pass2"]),
    });
    assert.equal(p2Url.messages[0]!.text, p1Url.messages[0]!.text, "pass-2 already-cleaned URL secret output must NOT drift");
    assert.deepEqual(p2Url.messages[0]!.rawGoogleParts, p1Url.messages[0]!.rawGoogleParts);

    // 2) maxConsecutiveBlankLines === 0 removes blank lines separating identical lines; pass 2 must NOT fold them further.
    const blankSepBody = Array.from({ length: 40 }, () => "same non-blank log line with padding for size threshold").join("\n\n") + "\n" + "tail ".repeat(600);
    const blankMsg: BiliMessage = {
        id: "m_blank0_pass2",
        role: "tool",
        contentType: "tool-result",
        toolName: "run_command",
        text: blankSepBody,
    };
    const p1Blank = applyLiveZoneIngestClean([blankMsg], {
        config: { enabled: true, redactSecrets: false, minChars: 1200, maxConsecutiveBlankLines: 0, repeatLineThreshold: 4 },
        ledger: createIngestCleanLedger(),
    });
    const p2Blank = applyLiveZoneIngestClean(p1Blank.messages, {
        config: { enabled: true, redactSecrets: false, minChars: 1200, maxConsecutiveBlankLines: 0, repeatLineThreshold: 4 },
        ledger: p1Blank.ledger,
        alreadySentIds: new Set(["m_blank0_pass2"]),
    });
    assert.equal(p2Blank.messages[0]!.text, p1Blank.messages[0]!.text, "pass-2 already-cleaned maxConsecutiveBlankLines=0 output must NOT drift");
});

test("prepareGoogle: 1-msg deactivation turn followed by 11-msg unannounced rewrite rebases zombie blocks (91ef5685 regression)", async () => {
    const { prepareGoogle } = await import("../src/server/prepare-google.ts");
    const { loadOptions } = await import("../src/config.ts");
    const { resolvePrompts } = await import("acp-kernel");

    const baseOpts = loadOptions({});
    const prompts = resolvePrompts(undefined);
    const fakeReq = { headers: {} } as unknown as import("node:http").IncomingMessage;
    const cfg = applyCompressSettings(defaultConfig(200_000), 200_000, {}) as Config;
    cfg.preserveRecentMessages = 2;
    cfg.preserveRecentTokens = 200;

    const core = createCore();
    const session = getSession(`zombie-91ef5685-${Math.random().toString(36).slice(2)}`);

    const earlyPayload = { role: "user", parts: [{ text: "early folded payload with unique marker text_wait_rs_hash_seed " + "a".repeat(900) }] };
    const turn1Contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [earlyPayload];
    for (let i = 1; i < 24; i++) {
        turn1Contents.push({
            role: i % 2 === 1 ? "model" : "user",
            parts: [{ text: `turn1 history message ${i} ` + "b".repeat(800) }],
        });
    }

    const p1 = await prepareGoogle(
        { contents: structuredClone(turn1Contents) },
        baseOpts,
        core,
        cfg,
        prompts,
        {},
        () => {},
        session,
        false,
        200_000,
        "gemini-4-neon-xhigh",
        true,
        false,
        "http://127.0.0.1:9999",
        fakeReq,
    );

    const startRef = session.state.messageRefs.byRaw[p1.originalMessages[0]!.id]!;
    const endRef = session.state.messageRefs.byRaw[p1.originalMessages[9]!.id]!;
    const foldRes = applyRanges(
        parseCompressInput({
            content: [{
                startId: startRef,
                endId: endRef,
                topic: "Early folded segment",
                summary: "Folded early turns including text_wait_rs_hash_seed before unannounced client history rewrite.",
            }],
        }),
        {
            core,
            config: cfg,
            messages: p1.processedMessages,
            compressMessages: p1.originalMessages,
            session,
            log: () => {},
        },
    );
    assert.equal(foldRes.outcome, "applied");
    assert.equal(session.state.blocks.filter((b) => b.active).length, 1);

    // Turn 2: Client sends 1 unrelated message (< REWRITE_MIN_INCOMING_TOTAL), deactivating b1 via syncBlocks without firing rewrite.
    await prepareGoogle(
        { contents: [{ role: "user", parts: [{ text: "single ping turn" }] }] },
        baseOpts,
        core,
        cfg,
        prompts,
        {},
        () => {},
        session,
        false,
        200_000,
        "gemini-4-neon-xhigh",
        true,
        false,
        "http://127.0.0.1:9999",
        fakeReq,
    );
    assert.equal(session.state.blocks.some((b) => b.active), false, "Turn 2 deactivates block without firing rewrite");

    // Turn 3: Client sends 11 messages (1 known surviving message + 10 brand-new messages).
    const turn3Contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [
        structuredClone(turn1Contents[turn1Contents.length - 1]!),
    ];
    for (let i = 1; i <= 10; i++) {
        turn3Contents.push({
            role: i % 2 === 1 ? "model" : "user",
            parts: [{ text: `rewritten session turn ${i} ` + "c".repeat(400) }],
        });
    }
    await prepareGoogle(
        { contents: structuredClone(turn3Contents) },
        baseOpts,
        core,
        cfg,
        prompts,
        {},
        () => {},
        session,
        false,
        200_000,
        "gemini-4-neon-xhigh",
        true,
        false,
        "http://127.0.0.1:9999",
        fakeReq,
    );

    const boundary = session.metadata.compactionBoundary as { preTurnRebase?: boolean; archivedBlocks?: string[] } | undefined;
    assert.equal(boundary?.preTurnRebase, true, "Turn 3 must trigger pre-turn rewrite rebase even when blocks were deactivated");
    assert.equal(session.state.blocks.length, 0, "pre-turn rebase must clear deactivated zombie blocks");
    assert.ok(boundary?.archivedBlocks?.includes("b1"), "b1 must be archived");

    // Turn 4: Same content-hash payload from Turn 1 re-appears in the new history — must NOT resurrect b1.
    await prepareGoogle(
        { contents: [...turn3Contents, structuredClone(earlyPayload)] },
        baseOpts,
        core,
        cfg,
        prompts,
        {},
        () => {},
        session,
        false,
        200_000,
        "gemini-4-neon-xhigh",
        true,
        false,
        "http://127.0.0.1:9999",
        fakeReq,
    );
    assert.equal(session.state.blocks.length, 0, "re-appearance of previously covered hash must not resurrect archived block");
});

test("compress-audit false_resolution_risk flags premature passing/fixed claims, honors verifying tools, and excludes agent dirs", () => {
    const knownRefs = new Set(["m00001", "m00002", "m00003"]);
    const errMsg: CoreMessage = {
        id: "t-err",
        role: "tool",
        contentType: "tool-result",
        toolName: "bash",
        text: "FAIL tests/auth.test.ts\nAssertionError: expected 200 to equal 401\nCommand exited with code 1\n" + "pad ".repeat(150),
    };
    const editMsg: CoreMessage = {
        id: "t-edit",
        role: "tool",
        contentType: "tool-result",
        toolName: "edit_file",
        text: "Edited src/auth.ts and src/session.ts cleanly.",
    };
    const passMsg: CoreMessage = {
        id: "t-pass",
        role: "tool",
        contentType: "tool-result",
        toolName: "bash",
        text: "PASS tests/auth.test.ts\n0 failed, 12 passed\nExit code: 0",
    };

    // 1. Trailing failure followed only by non-verifying edit_file + passing claim -> warn:false_resolution_risk
    const falsePass = auditCompressedBlock(
        "b-fr1",
        "已修复 src/auth.ts 和 src/session.ts 的问题，测试全部通过 (m00001).",
        [errMsg, editMsg],
        { config: { enabled: true, mode: "strict", minSourceTokens: 200 }, knownRefs, sourceTokens: 600 },
    );
    assert.equal(falsePass.passed, true, "false_resolution_risk must be warn-only even in strict mode");
    assert.ok(falsePass.findings.some((f) => f.code === "false_resolution_risk" && f.severity === "warn"));

    // 2. Trailing failure + bare fixed claim without mentioning failure or unresolved -> warn:false_resolution_risk
    const bareFixed = auditCompressedBlock(
        "b-fr2",
        "Fixed src/auth.ts and src/session.ts cleanly.",
        [errMsg],
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 600 },
    );
    assert.ok(bareFixed.findings.some((f) => f.code === "false_resolution_risk"));

    // 3. Explicit unresolved qualifier stays clean
    const honestUnresolved = auditCompressedBlock(
        "b-fr3",
        "Edited src/auth.ts and src/session.ts after FAIL (exit code 1); fix remains unresolved / 待重跑验证。",
        [errMsg, editMsg],
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 600 },
    );
    assert.equal(honestUnresolved.findings.some((f) => f.code === "false_resolution_risk"), false);

    // 4. Subsequent passing bash run clears trailing error
    const verifiedPass = auditCompressedBlock(
        "b-fr4",
        "Fixed src/auth.ts and src/session.ts; all tests pass now.",
        [errMsg, editMsg, passMsg],
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 600 },
    );
    assert.equal(verifiedPass.findings.some((f) => f.code === "false_resolution_risk"), false);

    // 5. Agent skill/config paths (.agents/, .codex/, .claude/) are excluded from missing_paths
    const agentPathMsgs: CoreMessage[] = [
        {
            id: "ag-1",
            role: "user",
            contentType: "text",
            text: [
                "Read C:\\Users\\demo\\.agents\\skills\\helper\\scripts\\check.py",
                "Read C:\\Users\\demo\\.codex\\skills\\qa\\guide.md",
                "Read C:\\Users\\demo\\.claude\\rules\\style.md",
                "Updated src/server/proxy.ts and src/cache/ledger.ts.",
            ].join("\n"),
        },
    ];
    const agentAudit = auditCompressedBlock(
        "b-ag",
        "Updated src/server/proxy.ts and src/cache/ledger.ts.",
        agentPathMsgs,
        { config: { enabled: true, minSourceTokens: 100 }, sourceTokens: 2000 },
    );
    assert.equal(agentAudit.findings.length, 0, `agent paths should not trigger missing_paths: ${JSON.stringify(agentAudit.findings)}`);
});

test("groundRelativeDates skips historical header dates, uses linear fence/backtick mask, and handles extended vocabulary safely", () => {
    // 1. Historical leading header (>= 2 days off referenceDate) skips grounding
    const oldLog = "Date: 2023-03-22\nYesterday the cluster restarted and today alerts fired.";
    const oldBracket = "[2025-11-01] Log snapshot\n昨天服务异常，今天继续排查。";
    assert.equal(groundRelativeDates(oldLog, "2026-12-10").changed, false);
    assert.equal(groundRelativeDates(oldBracket, "2026-12-10").changed, false);

    // Multi-day header ending on referenceDate still grounds
    const currentRange = "Occurred: 2026-11-01 – 2026-12-10\n昨天完成了验证。";
    const currentRes = groundRelativeDates(currentRange, "2026-12-10");
    assert.equal(currentRes.changed, true);
    assert.ok(currentRes.text.includes("昨天 (2026-12-09)"));

    // 2. Linear fence & multi-backtick protection (including ~~~ and unclosed ``` fences)
    const fenced = [
        "昨晚复现了一次，大后天上线，3天后复查，in 3 days follow up。",
        "上周三和 next Monday 需要对齐。",
        "Keep ``yesterday`` and `` `today` `` untouched.",
        "~~~md",
        "yesterday in tilde fence",
        "~~~",
        "```ts",
        "const x = 'tomorrow in unclosed fence';",
    ].join("\n");
    const grounded = groundRelativeDates(fenced, "2026-12-10"); // Thursday
    assert.equal(grounded.changed, true);
    assert.ok(grounded.text.includes("昨晚 (2026-12-09)"));
    assert.ok(grounded.text.includes("大后天 (2026-12-13)"));
    assert.ok(grounded.text.includes("3天后 (2026-12-13)"));
    assert.ok(grounded.text.includes("in 3 days (2026-12-13)"));
    assert.ok(grounded.text.includes("上周三 (2026-12-02)"));
    assert.ok(grounded.text.includes("next Monday (2026-12-14)"));
    assert.ok(grounded.text.includes("``yesterday``"));
    assert.ok(grounded.text.includes("`` `today` ``"));
    assert.ok(grounded.text.includes("yesterday in tilde fence"));
    assert.ok(grounded.text.includes("tomorrow in unclosed fence"));
    assert.equal(groundRelativeDates(grounded.text, "2026-12-10").changed, false, "must be idempotent");

    // 3. Compound false-positive guards remain intact
    for (const phrase of ["赶上周五发布", "查看上周日志", "本周日常巡检", "下周日程表", "上周天气不错", "3天后续观察", "第3天后", "within 3 days"]) {
        const res = groundRelativeDates(phrase, "2026-12-10");
        assert.equal(res.changed, false, `guard phrase "${phrase}" must not be modified, got: ${res.text}`);
    }
});

test("compress-audit recognizes plural errors/flaked after stripping headers & 0 errors, and ignores control tools for resolution", () => {
    const knownRefs = new Set(["m00001", "m00002", "m00003"]);
    const errMsg: CoreMessage = {
        id: "e-flake",
        role: "tool",
        contentType: "tool-result",
        toolName: "bash",
        text: "FAIL tests/text_wait_tests.rs\n1 failed in timer check\nCommand exited with exit code 1\n" + "pad ".repeat(140),
    };
    const planMsg: CoreMessage = {
        id: "p-ui",
        role: "tool",
        contentType: "tool-result",
        toolName: "enter_plan_mode",
        text: "Plan mode is on. Review run output.",
    };
    const stepsMsg: CoreMessage = {
        id: "p-steps",
        role: "tool",
        contentType: "tool-result",
        toolName: "update_steps",
        text: "OK",
    };

    const withFlake = auditCompressedBlock(
        "b-flk",
        "Verification & Errors:\n- 0 errors\n- tests/text_wait_tests.rs flaked twice on wall-clock timers",
        [errMsg],
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 600 },
    );
    assert.equal(withFlake.findings.some((f) => f.code === "missing_error_signal"), false, "flaked must satisfy error mention");

    const zeroOnlyHeader = auditCompressedBlock(
        "b-zero",
        "Verification & Errors:\n- 0 errors\nReviewed tests/text_wait_tests.rs output.",
        [errMsg],
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 600 },
    );
    assert.equal(zeroOnlyHeader.findings.some((f) => f.code === "missing_error_signal"), true, "header + 0 errors alone must still warn on real failure");

    const controlAfterFail = auditCompressedBlock(
        "b-ctl",
        "Updated tests/text_wait_tests.rs; all tests pass now.",
        [errMsg, planMsg, stepsMsg],
        { config: { enabled: true, minSourceTokens: 200 }, knownRefs, sourceTokens: 600 },
    );
    assert.equal(controlAfterFail.findings.some((f) => f.code === "false_resolution_risk"), true, "enter_plan_mode/update_steps must not clear trailing failure");
});
