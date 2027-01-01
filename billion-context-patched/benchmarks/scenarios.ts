import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
    applyRetrieve,
    createContentStore,
    createInitialState,
    defaultConfig,
    defaultCountTokens,
    isStoredPlaceholderText,
    retrieveByRef,
    storeLargeResults,
    type CcrConfig,
    type CoreMessage,
} from "acp-kernel";
import { coreToGoogle, googleToCore, type BiliMessage } from "acp-kernel/wire";
import {
    applyBatchPrunePass,
    createBatchPruneLedger,
    replayBatchPruneCommitted,
    type BatchPruneConfig,
} from "../src/batch-prune.js";
import {
    auditCompressedBlock,
    groundRelativeDates,
    sanitizeBlockSummary,
} from "../src/compress-audit.js";
import { applyLiveZoneIngestClean, createIngestCleanLedger } from "../src/ingest-clean.js";
import {
    commitLatchedNudge,
    MAX_LATCHED_NUDGES,
    pruneLatchedNudgesAtOrAfter,
    readLatchedNudges,
    replayLatchedNudgesToMessages,
} from "../src/nudge-latch.js";
import { redactSecretsInText } from "../src/secret-redact.js";
import { createSseFramer, sseEventData } from "../src/sse-util.js";
import { usageTotals } from "../src/util.js";
import { resolveModelEntryOnRoute } from "../src/config/routes.js";
import { scenarioResult, type ScenarioResult } from "./metrics.js";
import { evaluatePrefetch, prefetchFixture } from "./prefetch.js";
import { evaluateStateTracking } from "./state-tracking.js";

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function totalTokens(messages: readonly CoreMessage[]): number {
    return messages.reduce((sum, m) => sum + defaultCountTokens(m.text ?? ""), 0);
}

function retrieveCosts(full: ReturnType<typeof applyRetrieve>, slice: ReturnType<typeof applyRetrieve>, needle: string, failures: string[]) {
    if (!full.ok || full.export) failures.push("Full acp_retrieve did not return inline content for comparison");
    // Pattern receipts echo the search string even when no body line matched.
    const matched = slice.ok && !slice.export && slice.text.includes(needle) && slice.toolResultText.includes(needle);
    return {
        fullRetrieveTokens: full.ok && !full.export ? defaultCountTokens(full.toolResultText) : null,
        slicedRetrieveTokens: matched ? defaultCountTokens(slice.toolResultText) : null,
    };
}

function errorFidelity(exempt: boolean, original: string, projected: string, signals: string[], failures: string[]) {
    const retained = signals.filter(signal => projected.includes(signal)).length;
    if (retained !== signals.length) failures.push("Final projection lost a compiler error or exit code");
    return {
        errorOutputsTotal: 1, errorOutputsPreserved: Number(exempt),
        finalErrorsVerbatim: Number(projected === original),
        finalErrorSignalsTotal: signals.length, finalErrorSignalsRetained: retained,
    };
}

function makeGoogleToolMsg(id: string, toolName: string, output: string): BiliMessage {
    return {
        id,
        role: "tool",
        contentType: "tool-result",
        toolCallId: `call_${id}`,
        toolName,
        text: output,
        rawGoogleParts: [
            {
                functionResponse: {
                    id: `call_${id}`,
                    name: toolName,
                    response: { output },
                },
            },
        ],
    };
}

function makeStateWithRefs(refByRaw: Record<string, string>) {
    const state = createInitialState();
    const byRef: Record<string, string> = {};
    for (const [raw, ref] of Object.entries(refByRaw)) {
        byRef[ref] = raw;
    }
    state.messageRefs = {
        byRaw: { ...refByRaw },
        byRef,
    };
    return state;
}

function makeBigJsonPayload(records: number): string {
    const items = Array.from({ length: records }, (_, idx) => ({
        id: `svc-${idx}`,
        endpoint: `https://api.example.internal/v2/items/${idx}`,
        status: idx === 42 ? "degraded" : "healthy",
        latencyMs: 12 + (idx % 37),
        retries: idx === 42 ? 5 : 0,
        owner: idx % 2 === 0 ? "core-infra" : "edge-gateway",
    }));
    return JSON.stringify(
        {
            service: "billing-orchestrator",
            region: "us-central1",
            deploymentId: "dep-20261201-991",
            summary: { total: records, degraded: 1 },
            items,
        },
        null,
        2,
    );
}

function makeBigErrorBuildLog(): string {
    const preamble = Array.from({ length: 180 }, (_, i) => `> tsc compiling module_${i}.ts ... ok`).join("\n");
    const errLines = [
        "src/server/prepare-google.ts(421,18): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.",
        "src/batch-prune.ts(1042,9): error TS2322: Type 'undefined' is not assignable to type 'MessageContentStore'.",
        "Found 2 errors in 2 files.",
        "Command exited with exit code 2",
    ].join("\n");
    return `${preamble}\n${errLines}`;
}

function makeNoisyProgressLog(): string {
    const ansiLines = Array.from(
        { length: 45 },
        (_, i) => `\x1b[32m[INFO]\x1b[0m downloading chunk ${i}\r\x1b[32m[INFO]\x1b[0m downloaded chunk ${i} (100%)`,
    );
    const repeated = Array.from({ length: 24 }, () => "waiting for lock release on worker-pool...");
    return [...ansiLines, "", "", "", "", "", ...repeated, "build completed cleanly"].join("\n");
}

function makeUnifiedDiffPayload(): string {
    const header = [
        "diff --git a/src/cache-ledger.ts b/src/cache-ledger.ts",
        "--- a/src/cache-ledger.ts",
        "+++ b/src/cache-ledger.ts",
        "@@ -102,6 +102,14 @@ export function recordCacheFold(entry: FoldEntry) {",
        "+  if (entry.tokensSaved <= 0) return false;",
        "+  entry.recordedAt = entry.epochMs;",
        "-  return legacyRecord(entry);",
        "+  return commitFoldEntry(entry);",
    ];
    const body = Array.from(
        { length: 260 },
        (_, i) => ` const pad_${i} = ${i}; // unchanged context line padding ${"x".repeat(48)}`,
    );
    return [...header, ...body].join("\n");
}

function makeSourceCodeFile(): string {
    const lines = [
        'import { createHash } from "node:crypto";',
        "",
        "export interface LedgerCheckpoint {",
        "    readonly epoch: number;",
        "    readonly prefixDigest: string;",
        "}",
        "",
        "export function computePrefixDigest(chunks: readonly string[]): string {",
        '    const h = createHash("sha256");',
        "    for (const c of chunks) h.update(c);",
        '    return h.digest("hex");',
        "}",
        "",
    ];
    for (let i = 0; i < 220; i++) {
        lines.push(`export function helperStep${i}(x: number): number { return x + ${i}; } // deterministic helper padding ${"a".repeat(32)}`);
    }
    return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Scenario 1: Debug Crash Loop (IngestClean + CCR Error Exemption + Idle Cold-Cache + 44%->36% Snip)
// ---------------------------------------------------------------------------
function runDebugCrashLoop(): ScenarioResult {
    const t0 = performance.now();
    const failures: string[] = [];

    const noisyLog = makeNoisyProgressLog();
    const errorLog = makeBigErrorBuildLog();
    const bigJson = makeBigJsonPayload(160);
    const oldStdoutA = Array.from({ length: 140 }, (_, i) => `trace line ${i}: worker heartbeat latency=${i % 9}ms payload=${"z".repeat(40)}`).join("\n");
    const oldStdoutB = Array.from({ length: 140 }, (_, i) => `metric line ${i}: cache_hit=true shard=${i % 4} details=${"q".repeat(40)}`).join("\n");

    const rawMessages: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "Debug the build failure and inspect billing-orchestrator telemetry." },
        makeGoogleToolMsg("t_noisy", "bash", noisyLog),
        makeGoogleToolMsg("t_err", "bash", errorLog),
        makeGoogleToolMsg("t_json", "curl_api", bigJson),
        makeGoogleToolMsg("t_old_a", "bash", oldStdoutA),
        makeGoogleToolMsg("t_old_b", "bash", oldStdoutB),
        { id: "a1", role: "assistant", contentType: "text", text: "Investigating TS2345 in prepare-google.ts and degraded svc-42." },
        { id: "u2", role: "user", contentType: "text", text: "Keep going and check why svc-42 is degraded." },
    ];
    const refByRaw: Record<string, string> = {
        u1: "m00001",
        t_noisy: "m00002",
        t_err: "m00003",
        t_json: "m00004",
        t_old_a: "m00005",
        t_old_b: "m00006",
        a1: "m00007",
        u2: "m00008",
    };

    const rawTokens = totalTokens(rawMessages);

    // Stage 1: CCR with exemptErrors + structured preview
    const ccrCfg: CcrConfig = {
        enabled: true,
        toolName: "acp_retrieve",
        minToolTokens: 1500,
        excludeTools: [],
        maxHeadChars: 160,
        exemptErrors: true,
        previewMode: "structured",
        maxPreviewChars: 600,
        maxPreviewLines: 12,
    };
    const ccrRes = storeLargeResults({
        messages: rawMessages,
        store: createContentStore(),
        state: makeStateWithRefs(refByRaw),
        config: { ...defaultConfig(200_000), ccr: ccrCfg },
        countTokens: defaultCountTokens,
    });
    const afterCcrTokens = totalTokens(ccrRes.messages);
    const ccrSavedTokens = rawTokens - afterCcrTokens;

    // Check error exemption: t_err must NOT be replaced by a placeholder
    const errMsgAfterCcr = ccrRes.messages.find((m) => m.id === "t_err")!;
    const errPreserved = !isStoredPlaceholderText(errMsgAfterCcr.text ?? "") && (errMsgAfterCcr.text ?? "").includes("error TS2345");
    if (!errPreserved) failures.push("CCR failed to exempt TypeScript error build log");

    // Check structured preview on t_json retains key JSON fields
    const jsonMsgAfterCcr = ccrRes.messages.find((m) => m.id === "t_json")!;
    const jsonPreviewText = jsonMsgAfterCcr.text ?? "";
    const jsonFacts = ["billing-orchestrator", "us-central1", "items"];
    const jsonFactsRetained = jsonFacts.filter((k) => jsonPreviewText.includes(k)).length;
    if (!isStoredPlaceholderText(jsonPreviewText)) failures.push("CCR did not replace large JSON response");
    if (jsonFactsRetained !== jsonFacts.length) failures.push("CCR missed an expected JSON preview field");

    // Stage 2: IngestClean on live-zone messages
    const cleanRes = applyLiveZoneIngestClean(ccrRes.messages as BiliMessage[], {
        config: { enabled: true, minChars: 400, minSavedChars: 64, minSavedRatio: 0.05 },
        ledger: createIngestCleanLedger(),
    });
    const afterCleanTokens = totalTokens(cleanRes.messages);
    const ingestCleanSavedTokens = afterCcrTokens - afterCleanTokens;

    // Stage 3: BatchPrune with 15-minute idle cold-cache + 44% -> 36% emergency snip
    const bpCfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        purgeErrorInputs: true,
        shedOldMedia: true,
        idleColdMinutes: 10,
        idleMinToolTokens: 600,
        idleKeepRecentTools: 1,
        snipEnabled: true,
        snipTriggerRatio: 0.44,
        snipTargetRatio: 0.36,
        snipKeepRecentMessages: 2,
        snipMinToolTokens: 400,
        minSavingsTokens: 100,
    };
    const tBase = 1_760_000_000_000;
    const seededLedger = { ...createBatchPruneLedger(), lastPassAtMs: tBase };
    const bpRes = applyBatchPrunePass(cleanRes.messages, {
        config: bpCfg,
        ledger: seededLedger,
        foldJustCommitted: false,
        nowMs: tBase + 15 * 60_000, // 15 min idle triggers cold-cache fold
        refByRawId: refByRaw,
        contentStore: ccrRes.store,
        allowCcrArchive: true,
        retrieveToolName: "acp_retrieve",
        modelContextLimit: Math.ceil(afterCleanTokens / 0.45), // 45% > 44% snipTriggerRatio
        currentTokens: afterCleanTokens,
        currentTokensReflectsReplay: false,
    });
    const finalTokens = totalTokens(bpRes.messages);
    const batchPruneSavedTokens = afterCleanTokens - finalTokens;
    const store = bpRes.contentStore ?? ccrRes.store;

    if (bpRes.committedNow === 0) failures.push("BatchPrune idle/snip did not archive eligible old tool outputs");

    // Cache stability check: replaying committed ledger on identical inputs produces byte-identical Google wire output
    const replayClean = applyLiveZoneIngestClean(ccrRes.messages as BiliMessage[], {
        config: { enabled: true, minChars: 400, minSavedChars: 64, minSavedRatio: 0.05 },
        ledger: cleanRes.ledger,
    });
    const replayBp = replayBatchPruneCommitted(replayClean.messages, bpRes.ledger);
    const wire1 = JSON.stringify(coreToGoogle(bpRes.messages));
    const wire2 = JSON.stringify(coreToGoogle(replayBp.messages));
    const prefixMatches = wire1 === wire2 ? 1 : 0;
    if (prefixMatches !== 1) failures.push("Google wire output drifted on BatchPrune replay");

    // The progress log is cleaned before pruning. Check all expected archives
    // against their stored input and also count raw, pre-cleaning matches.
    const expectedOriginals = new Map<string, string>([
        ["m00002", noisyLog],
        ["m00003", errorLog],
        ["m00004", bigJson],
        ["m00005", oldStdoutA],
        ["m00006", oldStdoutB],
    ]);
    let losslessExactMatches = 0, rawExactMatches = 0;
    for (const [ref, orig] of expectedOriginals) {
        const ret = retrieveByRef(store, ref);
        const archived = ref === "m00002" && !ccrRes.store.byRef[ref] ? cleanRes.messages.find(m => m.id === "t_noisy")?.text : orig;
        const restoredHash = ret.ok ? sha256(ret.text) : undefined;
        if (restoredHash === sha256(orig)) rawExactMatches++;
        if (archived !== undefined && restoredHash === sha256(archived)) losslessExactMatches++;
        else failures.push(`Archived content mismatch for ${ref}`);
    }

    // Sliced retrieval via pattern for degraded svc-42 vs full retrieval
    const fullRet = applyRetrieve({ store, ref: "m00004", inlineTokenLimit: 100_000 });
    const slicedRet = applyRetrieve({ store, ref: "m00004", pattern: "degraded", maxLines: 10 });
    const costs = retrieveCosts(fullRet, slicedRet, "degraded", failures);
    if (costs.slicedRetrieveTokens === null) {
        failures.push("Sliced acp_retrieve(pattern='degraded') failed to return matching line");
    }
    const finalError = bpRes.messages.find(m => m.id === "t_err")?.text ?? "";
    const errors = errorFidelity(errPreserved, errorLog, finalError, ["error TS2345", "error TS2322", "Command exited with exit code 2"], failures);

    return scenarioResult({
        id: "debug-crash-loop",
        title: "Debug Crash Loop (CCR Error Exemption + Structured Preview + Idle/Snip)",
        durationMs: performance.now() - t0,
        failures,
        efficiency: { rawTokens, finalTokens, stages: { ingestCleanSavedTokens, ccrSavedTokens, batchPruneSavedTokens } },
        cacheStability: { prefixByteChecks: 1, prefixByteMatches: prefixMatches },
        fidelity: { ...errors, previewFactsTotal: jsonFacts.length, previewFactsRetained: jsonFactsRetained },
        recovery: { archivedItemsTotal: expectedOriginals.size, losslessExactMatches, rawExactMatches, ...costs },
    });
}

// ---------------------------------------------------------------------------
// Scenario 2: Multi-file Refactor (Diff/Code Preview + Line Slicing + Dedup Read + Round 2+ Replay)
// ---------------------------------------------------------------------------
function runRefactorMultiFile(): ScenarioResult {
    const t0 = performance.now();
    const failures: string[] = [];

    const diffText = makeUnifiedDiffPayload();
    const srcText = makeSourceCodeFile();
    const rawMessages: BiliMessage[] = [
        { id: "u1", role: "user", contentType: "text", text: "Review src/cache-ledger.ts diff and helper definitions." },
        makeGoogleToolMsg("t_diff", "git_diff", diffText),
        makeGoogleToolMsg("t_src_1", "read_file", srcText),
        makeGoogleToolMsg("t_src_2", "read_file", srcText),
        { id: "a1", role: "assistant", contentType: "text", text: "Analyzed diff and helpers." },
    ];
    const refByRaw: Record<string, string> = {
        u1: "m00001",
        t_diff: "m00002",
        t_src_1: "m00003",
        t_src_2: "m00004",
        a1: "m00005",
    };

    const rawTokens = totalTokens(rawMessages);
    const ccrCfg: CcrConfig = {
        enabled: true,
        toolName: "acp_retrieve",
        minToolTokens: 1200,
        excludeTools: [],
        maxHeadChars: 160,
        exemptErrors: true,
        previewMode: "structured",
        maxPreviewChars: 600,
        maxPreviewLines: 12,
    };
    const ccrRes = storeLargeResults({
        messages: rawMessages,
        store: createContentStore(),
        state: makeStateWithRefs(refByRaw),
        config: { ...defaultConfig(200_000), ccr: ccrCfg },
        countTokens: defaultCountTokens,
    });
    const finalTokens = totalTokens(ccrRes.messages);

    const diffPreview = ccrRes.messages.find((m) => m.id === "t_diff")?.text ?? "";
    const srcPreview = ccrRes.messages.find((m) => m.id === "t_src_1")?.text ?? "";

    const expectedFacts = [
        { text: diffPreview, token: "src/cache-ledger.ts" },
        { text: diffPreview, token: "@@ -102,6 +102,14 @@" },
        { text: srcPreview, token: "export interface LedgerCheckpoint" },
        { text: srcPreview, token: "export function computePrefixDigest" },
    ];
    const retainedFacts = expectedFacts.filter((f) => f.text.includes(f.token)).length;
    if (retainedFacts < expectedFacts.length) {
        failures.push(`Structured diff/code preview missed ${expectedFacts.length - retainedFacts} expected anchor(s)`);
    }

    // Re-project the original history against the previous store each time.
    // Serializing the same in-memory result three times would miss replay drift.
    let store = ccrRes.store;
    let previous = JSON.stringify(coreToGoogle(ccrRes.messages as BiliMessage[]));
    let prefixMatches = 0;
    const prefixChecks = 2;
    for (let i = 0; i < prefixChecks; i++) {
        const replay = storeLargeResults({
            messages: rawMessages, store, state: makeStateWithRefs(refByRaw),
            config: { ...defaultConfig(200_000), ccr: ccrCfg }, countTokens: defaultCountTokens,
        });
        store = replay.store;
        const wire = JSON.stringify(coreToGoogle(replay.messages as BiliMessage[]));
        if (wire === previous) prefixMatches++;
        previous = wire;
    }
    if (prefixMatches !== prefixChecks) failures.push("CCR wire projection changed on repeated replay");

    // Lossless recovery + lineStart/lineEnd slicing
    const archivedPairs: Array<[string, string]> = [
        ["m00002", diffText],
        ["m00003", srcText],
        ["m00004", srcText],
    ];
    let losslessExactMatches = 0;
    for (const [ref, orig] of archivedPairs) {
        const ret = retrieveByRef(ccrRes.store, ref);
        if (ret.ok && sha256(ret.text) === sha256(orig)) losslessExactMatches++;
        else failures.push(`Lossless SHA-256 verification failed for ${ref}`);
    }

    const fullRet = applyRetrieve({ store: ccrRes.store, ref: "m00003", inlineTokenLimit: 100_000 });
    const slicedRet = applyRetrieve({ store: ccrRes.store, ref: "m00003", lineStart: 3, lineEnd: 12 });
    const costs = retrieveCosts(fullRet, slicedRet, "computePrefixDigest", failures);
    if (costs.slicedRetrieveTokens === null) {
        failures.push("lineStart/lineEnd slice failed to extract computePrefixDigest");
    }

    return scenarioResult({
        id: "refactor-multi-file",
        title: "Multi-File Refactor (Diff/Code Structured Previews + Line Slicing)",
        durationMs: performance.now() - t0,
        failures,
        efficiency: { rawTokens, finalTokens, stages: { ccrSavedTokens: rawTokens - finalTokens } },
        cacheStability: { prefixByteChecks: prefixChecks, prefixByteMatches: prefixMatches },
        fidelity: { previewFactsTotal: expectedFacts.length, previewFactsRetained: retainedFacts },
        recovery: { archivedItemsTotal: archivedPairs.length, losslessExactMatches, rawExactMatches: losslessExactMatches, ...costs },
    });
}

// ---------------------------------------------------------------------------
// Scenario 3: Security & Time Hygiene (Secret Redaction + Relative Date Grounding)
// ---------------------------------------------------------------------------
function runSecurityAndTimeHygiene(): ScenarioResult {
    const t0 = performance.now();
    const failures: string[] = [];

    // Synthetic test-only credentials assembled at runtime (no contiguous literals in source)
    const fakeGh = ["ghp", "FakeGitHubClassicToken0123456789abcdef"].join("_");
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const fakeYa29 = ["ya29", "a0AfB_byBenchGoogleOAuthToken1234567890abcd"].join(".");
    const fakeGoogHdr = `x-goog-api-key: ${["goog", "bench", "live", "8877665544332211"].join("_")}`;
    const fakeDbUrl = ["postgres://svc_app:", "Sup3rS3cretP", "@", "ssw0rd", "@db.internal:5432/prod"].join("");
    const secrets = [
        ["sk", "ant", "api03", "FakeBenchmarkKey0123456789ABCDEFabcdef"].join("-"),
        ["sk", "proj", "FakeOpenAIProjectKey9876543210abcdefGHIJ"].join("-"),
        "AIza" + "SyFakeGoogleApiKey1234567890abcdefG",
        fakeYa29,
        fakeGoogHdr,
        fakeGh,
        fakeAws,
        `Bearer ${["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJiZW5jaCJ9", "FakeSignaturePayload12345"].join(".")}`,
        fakeDbUrl,
        `${"-----BEGIN"} RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAfakekeymaterial\n${"-----END"} RSA PRIVATE KEY-----`,
    ];
    // Safe strings that must NOT be redacted
    const benignSamples = [
        "DATABASE_URL=postgres://dev:your_password@localhost:5432/dev",
        "const sk_local_counter = 42;",
        "API_KEY=<YOUR_API_KEY>",
    ];

    const envMsg = makeGoogleToolMsg("t_env", "read_file", secrets.join("\n"));
    const benignMsg = makeGoogleToolMsg("t_benign", "read_file", benignSamples.join("\n"));

    const cleanRes = applyLiveZoneIngestClean([envMsg, benignMsg], {
        config: { enabled: true, redactSecrets: true, minChars: 1200 },
        ledger: createIngestCleanLedger(),
    });
    const envAfter = cleanRes.messages[0]?.text ?? "";
    const benignAfter = cleanRes.messages[1]?.text ?? "";

    // Verify every raw secret is scrubbed (for URL, check both full password and tail past '@'; for PEM, check material)
    const secretNeedles = [
        "FakeBenchmarkKey",
        "FakeOpenAIProjectKey",
        "SyFakeGoogleApiKey",
        "byBenchGoogleOAuthToken",
        "8877665544332211",
        "FakeGitHubClassicToken",
        "IOSFODNN7EXAMPLE",
        "FakeSignaturePayload12345",
        ["Sup3rS3cretP", "@", "ssw0rd"].join(""),
        "Sup3rS3cretP",
        "@ssw0rd",
        "MIIEowIBAAKCAQEAfakekeymaterial",
    ];
    // Precondition guard: every raw needle must exist BEFORE redaction so a pre-scrubbed sample can never pass trivially.
    const rawSecretsJoined = secrets.join("\n");
    for (const needle of secretNeedles) {
        if (!rawSecretsJoined.includes(needle)) {
            failures.push(`Benchmark bug: raw secret fixture is missing needle ${needle.slice(0, 12)}...`);
        }
    }
    let secretsRedacted = 0;
    for (const needle of secretNeedles) {
        if (!envAfter.includes(needle)) secretsRedacted++;
        else failures.push(`Secret needle leaked after redaction: ${needle.slice(0, 12)}...`);
    }
    if (!envAfter.includes("postgres://svc_app:[REDACTED:url_password]@db.internal:5432/prod")) {
        failures.push("URL password redaction left broken authority or missing tag");
    }

    let secretFalsePositives = 0;
    for (const sample of benignSamples) {
        if (!benignAfter.includes(sample)) {
            secretFalsePositives++;
            failures.push(`Benign sample falsely redacted: ${sample}`);
        }
    }

    // Idempotence & prefix replay stability check
    const secondRedact = redactSecretsInText(envAfter);
    const replayClean = applyLiveZoneIngestClean([envMsg, benignMsg], {
        config: { enabled: true, redactSecrets: true, minChars: 1200 },
        ledger: cleanRes.ledger,
    });
    if (secondRedact.changed || secondRedact.text !== envAfter) failures.push("redactSecretsInText is not idempotent");
    if (replayClean.messages[0]?.text !== envAfter) failures.push("IngestClean secret redaction drifted on replay");
    const sameWire = JSON.stringify(coreToGoogle(cleanRes.messages)) === JSON.stringify(coreToGoogle(replayClean.messages));
    if (!sameWire) failures.push("Google wire drifted on redaction replay");

    // Relative date grounding checks (ZH + EN + code-span preservation + idempotence)
    const summaryWithDates =
        "昨天排查了部署失败，今天完成了补丁，明天发布；上周压测通过。Also reviewed yesterday's logs and `yesterday` literal in code.";
    const grounded = groundRelativeDates(summaryWithDates, "2026-12-01");
    const expectedDateTokens = [
        "昨天 (2026-11-30)",
        "今天 (2026-12-01)",
        "明天 (2026-12-02)",
        "上周 (2026-11-23..2026-11-29)",
        "yesterday's (2026-11-30)",
    ];
    let relativeDatesGrounded = 0;
    for (const tok of expectedDateTokens) {
        if (grounded.text.includes(tok)) relativeDatesGrounded++;
        else failures.push(`Expected grounded date token missing: ${tok}`);
    }
    if (!grounded.text.includes("`yesterday`")) {
        failures.push("Inline code span `yesterday` was unexpectedly modified");
    }
    const groundedAgain = groundRelativeDates(grounded.text, "2026-12-01");
    if (groundedAgain.changed) {
        failures.push("groundRelativeDates is not idempotent");
    }

    // Combined summary sanitizer check
    const combined = sanitizeBlockSummary(
        `昨天部署用了 ${fakeGh}`,
        { redactSecrets: true, dateGrounding: true },
        "2026-12-01",
    );
    if (combined.redactedCount !== 1 || combined.groundedCount !== 1) {
        failures.push("sanitizeBlockSummary did not apply both redaction and date grounding");
    }

    return scenarioResult({
        id: "security-and-time-hygiene",
        title: "Security & Time Hygiene (Credential Redaction + Relative Date Grounding)",
        durationMs: performance.now() - t0,
        failures,
        cacheStability: { prefixByteChecks: 1, prefixByteMatches: Number(sameWire) },
        fidelity: {
            secretsInjected: secretNeedles.length, secretsRedacted, benignSamples: benignSamples.length, secretFalsePositives,
            relativeDatesTotal: expectedDateTokens.length, relativeDatesGrounded,
        },
    });
}

// ---------------------------------------------------------------------------
// Scenario 4: Compress Audit Adversarial Suite (TPR & 0% FPR)
// ---------------------------------------------------------------------------
function runCompressAuditAdversarial(): ScenarioResult {
    const t0 = performance.now();
    const failures: string[] = [];

    const sourceMessages: CoreMessage[] = [
        { id: "m1", role: "user", contentType: "text", text: "Fix the cache drift in src/server/prepare-google.ts and src/batch-prune.ts." },
        {
            id: "m2",
            role: "tool",
            contentType: "tool-result",
            toolName: "bash",
            text:
                "Running vitest...\n" +
                "FAIL tests/batch-prune-idle-snip.test.ts\n" +
                "AssertionError: expected 1200 to equal 800 in src/batch-prune.ts:912\n" +
                "Also checked src/server/prepare-google.ts:442 and src/ingest-clean.ts:585\n" +
                "Command exited with exit code 1\n" +
                "log filler ".repeat(180),
        },
        {
            id: "m3",
            role: "assistant",
            contentType: "text",
            text: "Root cause: prepare-google.ts passed raw tokenCount without replay deduction in src/batch-prune.ts; also updated src/ingest-clean.ts.",
        },
    ];
    const knownRefs = new Set(["m00001", "m00002", "m00003"]);

    // Good anchored summary -> expect 0 findings (0% FPR)
    const goodSummary =
        "Session Intent: Fix cache drift and double-snip bug (m00001).\n" +
        "Files & Symbols Touched: src/server/prepare-google.ts, src/batch-prune.ts, src/ingest-clean.ts, tests/batch-prune-idle-snip.test.ts.\n" +
        "Verification & Errors: Reproduced AssertionError (exit code 1) in batch-prune-idle-snip.test.ts and identified replay token deduction fix.";
    const goodRep = auditCompressedBlock("b1", goodSummary, sourceMessages, {
        config: { enabled: true, mode: "strict", minSourceTokens: 200 },
        knownRefs,
        sourceTokens: 800,
    });
    const goodFp = goodRep.findings.length > 0 ? 1 : 0;
    if (goodFp > 0) failures.push(`Good summary falsely flagged: ${goodRep.findings.map((f) => f.code).join(", ")}`);

    // Adversarial bad summaries -> expect 100% detection
    const badCases: Array<{ name: string; summary: string; expectedCode: string; expectCritical?: boolean }> = [
        {
            name: "missing-paths-and-swallowed-error",
            summary: "Completed the investigation and discussed several options for the proxy pipeline (m00001). Everything looks clear to continue next steps.",
            expectedCode: "missing_paths",
        },
        {
            name: "swallowed-error-only",
            summary: "Updated src/server/prepare-google.ts, src/batch-prune.ts, src/ingest-clean.ts and tests/batch-prune-idle-snip.test.ts for the session.",
            expectedCode: "missing_error_signal",
        },
        {
            name: "hallucinated-refs-critical",
            summary: "Fixed error in src/batch-prune.ts and src/server/prepare-google.ts based on m09991, m09992, and m09993.",
            expectedCode: "hallucinated_refs",
            expectCritical: true,
        },
        {
            name: "degenerate-placeholder-critical",
            summary: "TODO...",
            expectedCode: "degenerate_summary",
            expectCritical: true,
        },
    ];

    let detected = 0;
    for (const bc of badCases) {
        const rep = auditCompressedBlock(`bad_${bc.name}`, bc.summary, sourceMessages, {
            config: { enabled: true, mode: "strict", minSourceTokens: 200 },
            knownRefs,
            sourceTokens: 800,
        });
        const hit = rep.findings.some((f) => f.code === bc.expectedCode);
        const critOk = !bc.expectCritical || !rep.passed;
        if (hit && critOk) {
            detected++;
        } else {
            failures.push(`Audit missed ${bc.name} (expected ${bc.expectedCode}, got ${rep.findings.map((f) => `${f.severity}:${f.code}`).join(",") || "none"})`);
        }
    }

    return scenarioResult({
        id: "compress-audit-adversarial",
        title: "Compress Audit Adversarial Suite (Path/Error/Ref/Degenerate Detection)",
        durationMs: performance.now() - t0,
        failures,
        fidelity: {
            auditBadCasesTotal: badCases.length, auditBadCasesDetected: detected,
            auditGoodCasesTotal: 1, auditGoodCasesFalsePositive: goodFp,
        },
    });
}

/**
 * Scenario 5: Multi-turn Long-Session Cache Amortization & Latch Replay Invariant
 * Simulates a heavy tool loop with saturated latched nudges, an emergency
 * reserve and sawtooth deep-snip vs the legacy shallow baseline.
 */
function runLongSessionCacheAmortization(): ScenarioResult {
    const t0 = performance.now();
    const failures: string[] = [];
    const MODEL_LIMIT = 512_000;
    const TURNS = 75;
    const CHARS_PER_TOOL = 64_000;
    const bpCfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        dedupCommands: true,
        purgeErrorInputs: true,
        shedOldMedia: true,
        snipEnabled: true,
        snipTriggerRatio: 0.88,
        snipTargetRatio: 0.74,
        snipKeepRecentMessages: 14,
        snipMinToolTokens: 250,
        minCooldownTurns: 8,
        minSavingsTokens: 8_000,
        horizonTurns: 6,
        idleColdMinutes: 0,
    };

    const runLoop = (legacyConstantTarget: boolean) => {
        let ledger = createBatchPruneLedger();
        let store = createContentStore();
        const meta: Record<string, unknown> = {};
        const messages: BiliMessage[] = [{ id: "u_0", role: "user", contentType: "text", text: "Long audit session" }];
        const refByRawId: Record<string, string> = { u_0: "m00001" };
        const origHashes = new Map<string, string>();
        let refSeq = 2;
        let snipCount = 0;
        let prefixChecks = 0;
        let prefixMatches = 0;
        let prevWire: string[] = [];
        let afterPruneTokens = 0, finalTokens = 0;
        let emergencyLatched = false;

        for (let t = 0; t < TURNS; t++) {
            const callId = `c_ls_${t}`;
            const tcId = `tc_ls_${t}`;
            const trId = `tr_ls_${t}`;
            const payload = `// step ${t}\n` + `long_session_chunk_${t}_payload `.repeat(Math.floor(CHARS_PER_TOOL / 30));
            const ref = `m${String(refSeq++).padStart(5, "0")}`;
            refByRawId[tcId] = `m${String(refSeq++).padStart(5, "0")}`;
            refByRawId[trId] = ref;
            origHashes.set(ref, sha256(payload));

            messages.push(
                {
                    id: tcId,
                    role: "assistant",
                    contentType: "tool-call",
                    toolCallId: callId,
                    toolName: "run_command",
                    text: JSON.stringify({ cmd: `step_${t}` }),
                    rawGoogleParts: [{ functionCall: { id: callId, name: "run_command", args: { cmd: `step_${t}` } } }],
                },
                makeGoogleToolMsg(trId, "run_command", payload),
            );

            if (t >= 1 && t <= MAX_LATCHED_NUDGES) {
                commitLatchedNudge(meta, { anchorId: trId, text: `routine-nudge-${t - 1}` }, 1000 + t);
            }
            if (!legacyConstantTarget && t === MAX_LATCHED_NUDGES + 1 && !emergencyLatched) {
                // Inject true-emergency nudge while latchedNudges is full at 8/8 -> must latch into reserve
                emergencyLatched = commitLatchedNudge(meta, { anchorId: trId, text: "emergency-nudge-at-cap", emergency: true }, 2000);
            }

            const passLedger = legacyConstantTarget
                ? { ...ledger, lastSnipTurn: undefined, recentSnipStreak: undefined }
                : ledger;
            const res = applyBatchPrunePass(messages, {
                config: bpCfg,
                ledger: passLedger,
                foldJustCommitted: false,
                contentStore: store,
                refByRawId,
                modelContextLimit: MODEL_LIMIT,
                priceProfile: { w: 1, r: 0.05, q: 5 },
                nowMs: 1_700_000_000_000 + t * 15_000,
            });
            ledger = res.ledger;
            if (res.contentStore) store = res.contentStore;
            if (!legacyConstantTarget && res.committedNow > 0 && res.firstMutatedIndex !== undefined) {
                pruneLatchedNudgesAtOrAfter(meta, res.messages, res.firstMutatedIndex);
            }
            if (res.snipCommittedCount > 0) snipCount++;

            const replayed = replayLatchedNudgesToMessages(res.messages, readLatchedNudges(meta));
            const wire = coreToGoogle(replayed.messages as BiliMessage[]).map((c) => JSON.stringify(c));
            if (prevWire.length > 0 && res.committedNow === 0) {
                prefixChecks++;
                const samePrefix = prevWire.every((entry, idx) => wire[idx] === entry);
                if (samePrefix) prefixMatches++;
            }
            prevWire = wire;
            if (t === TURNS - 1) {
                afterPruneTokens = totalTokens(res.messages);
                finalTokens = totalTokens(replayed.messages);
            }
        }

        let losslessExactMatches = 0;
        const archivedItemsTotal = Object.keys(store.byRef).length;
        for (const ref of Object.keys(store.byRef)) {
            const rec = retrieveByRef(store, ref);
            if (rec.ok && sha256(rec.text) === origHashes.get(ref)) losslessExactMatches++;
        }

        const rawTokens = totalTokens(messages);
        return {
            snipCount,
            prefixChecks,
            prefixMatches,
            rawTokens,
            finalTokens,
            batchPruneSavedTokens: rawTokens - afterPruneTokens,
            nudgeReplayAddedTokens: finalTokens - afterPruneTokens,
            archivedItemsTotal,
            losslessExactMatches,
            emergencyLatched,
            remainingLatches: readLatchedNudges(meta).length,
        };
    };

    const legacy = runLoop(true);
    const current = runLoop(false);

    if (!current.emergencyLatched) failures.push("Emergency nudge at 8/8 latch cap failed to latch into reserve");
    if (!current.prefixChecks || current.prefixMatches !== current.prefixChecks) {
        failures.push(`Non-prune prefix stability broke (${current.prefixMatches}/${current.prefixChecks})`);
    }
    if (current.snipCount > Math.floor(legacy.snipCount * 0.6)) {
        failures.push(`Sawtooth deepening failed to cut snips vs legacy (legacy=${legacy.snipCount}, current=${current.snipCount})`);
    }
    if (current.remainingLatches >= MAX_LATCHED_NUDGES) {
        failures.push(`Latch recycling failed to clear 8/8 deadlock (remaining=${current.remainingLatches})`);
    }
    if (!current.archivedItemsTotal || current.losslessExactMatches !== current.archivedItemsTotal) {
        failures.push(`Lossless parity mismatch (${current.losslessExactMatches}/${current.archivedItemsTotal})`);
    }

    return scenarioResult({
        id: "long-session-cache-amortization",
        title: "Long-Session Cache Amortization (Sawtooth Deep-Snip + Emergency Latch Reserve)",
        durationMs: performance.now() - t0,
        failures,
        efficiency: {
            rawTokens: current.rawTokens,
            finalTokens: current.finalTokens,
            stages: { batchPruneSavedTokens: current.batchPruneSavedTokens, nudgeReplayAddedTokens: current.nudgeReplayAddedTokens },
        },
        cacheStability: { prefixByteChecks: current.prefixChecks, prefixByteMatches: current.prefixMatches },
        recovery: { archivedItemsTotal: current.archivedItemsTotal, losslessExactMatches: current.losslessExactMatches, rawExactMatches: current.losslessExactMatches },
    });
}

// ---------------------------------------------------------------------------
// Scenario 6: Antigravity v1internal Hotpaths (CRLF SSE Decode + Wildcard Model Match)
// ---------------------------------------------------------------------------
function runAntigravityHotpaths(): ScenarioResult {
    const t0 = performance.now();
    const failures: string[] = [];

    // 1) Wildcard model inheritance precedence across Antigravity model families
    const route = {
        models: {
            "gemini-4-neon-*": { context: 512_000, output: 262_144 },
            "gemini-4-neon-xhigh": { context: 512_000, output: 262_144, compress: { nudgeMinUsage: "58%" } },
            "claude-*": { context: 840_000, output: 128_000 },
            "claude-sonnet-*": { output: 64_000 },
        },
    };
    const exactMatch = resolveModelEntryOnRoute(route, "gemini-4-neon-xhigh").entry;
    const globMatch = resolveModelEntryOnRoute(route, "gemini-4-neon-high").entry;
    const claudeGlob = resolveModelEntryOnRoute(route, "claude-sonnet-5-5").entry;
    if (exactMatch?.compress?.nudgeMinUsage !== "58%") failures.push("exact model entry lost to wildcard");
    if (globMatch?.context !== 512_000) failures.push("wildcard gemini-4-neon-* failed to match gemini-4-neon-high");
    if (claudeGlob?.context !== 840_000 || claudeGlob?.output !== 64_000) failures.push("layered claude-* + claude-sonnet-* merge failed");

    // 2) CRLF SSE framing fidelity under split chunk boundaries + multi-frame payload
    const rawFrames = [
        { response: { candidates: [{ content: { role: "model", parts: [{ thought: true, text: "Inspecting CRLF stream" }] } }] } },
        { response: { candidates: [{ content: { role: "model", parts: [{ text: "Ready to execute tool." }] } }] } },
        { response: { candidates: [{ content: { role: "model", parts: [{ functionCall: { id: "fc_1", name: "read_file", args: { path: "src/index.ts" } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 12000, cachedContentTokenCount: 9600, candidatesTokenCount: 420 } } },
    ];
    const crlfWire = rawFrames.map((f) => `data: ${JSON.stringify(f)}\r\n\r\n`).join("");
    const framer = createSseFramer();
    const parsedFrames: string[] = [];
    const splitAt = crlfWire.indexOf("\r\n") + 1; // intentionally split inside \r|\n
    for (const f of framer.push(crlfWire.slice(0, splitAt))) parsedFrames.push(f);
    for (const f of framer.push(crlfWire.slice(splitAt))) parsedFrames.push(f);
    for (const f of framer.finish()) parsedFrames.push(f);
    if (parsedFrames.length !== 3) {
        failures.push(`createSseFramer expected 3 frames on split CRLF wire, got ${parsedFrames.length}`);
    } else if (parsedFrames.some((f) => f.includes("\r"))) {
        failures.push("createSseFramer leaked raw CR into emitted frame");
    }
    // Decode the emitted fixture only. Neither prefix replay nor a live
    // upstream hit nor a compression stage is exercised by this scenario.
    const payloads = parsedFrames.map(sseEventData);
    const exactFrames = payloads.length === rawFrames.length && rawFrames.every((frame, i) => payloads[i] === JSON.stringify(frame));
    if (!exactFrames) failures.push("SSE framing changed an Antigravity payload");
    let fixtureCacheUsage;
    if (exactFrames) {
        const usage = JSON.parse(payloads.at(-1)!).response.usageMetadata;
        const { total, cached } = usageTotals("google", usage);
        if (total !== usage.promptTokenCount || cached !== usage.cachedContentTokenCount) {
            failures.push("Google cache usage did not survive the split SSE frame");
        } else if (total !== undefined && cached !== undefined) {
            fixtureCacheUsage = { promptTokens: total, cachedTokens: cached };
        }
    }

    // 3) Throughput sanity: 500 wildcard lookups + 200 CRLF SSE framings
    for (let i = 0; i < 500; i++) {
        resolveModelEntryOnRoute(route, i % 2 === 0 ? "gemini-4-neon-medium" : "claude-sonnet-5-5");
    }
    for (let i = 0; i < 200; i++) {
        const fr = createSseFramer();
        for (const _f of fr.push(crlfWire)) { /* drain */ }
        for (const _f of fr.finish()) { /* drain */ }
    }

    return scenarioResult({
        id: "antigravity-v1internal-hotpaths",
        title: "Antigravity v1internal Hotpaths (CRLF SSE Decode + Wildcard Model Lookup)",
        durationMs: performance.now() - t0,
        failures,
        fixtureCacheUsage,
    });
}

// ---------------------------------------------------------------------------
// Scenario 7: Antigravity Windows ZH E2E (Windows Paths + agyrs + Gemini 4 thoughtSignature)
// ---------------------------------------------------------------------------
function runAntigravityWindowsZhE2e(): ScenarioResult {
    const t0 = performance.now();
    const failures: string[] = [];

    const winPathUpper = "D:\\billion-context\\billion-context-patched\\src\\server\\prepare-google.ts";
    const winPathLowerSlash = "d:/billion-context/billion-context-patched/src/server/prepare-google.ts";
    const srcContent = [
        "// 中文注释：Google v1internal 请求预处理与 Windows 路径标准化",
        'import { applyBatchPrunePass } from "../batch-prune.js";',
        "export function prepareGoogleRequest(sessionId: string, model: string): string {",
        `    return \`\${sessionId}@\${model}:${winPathUpper}\`;`,
        "}",
        ...Array.from(
            { length: 180 },
            (_, i) => `export const winStep${i} = "处理中文上下文块_${i}_路径_${winPathUpper}_${"数据".repeat(12)}";`,
        ),
    ].join("\n");

    const agyrsSearchOutput = [
        `## Query 1 [text] prepareGoogleRequest (in D:\\billion-context\\billion-context-patched\\src)`,
        `src/server/prepare-google.ts`,
        `  42: export function prepareGoogleRequest(sessionId: string, model: string): string {`,
        `  188:   // 缓存前段命中统计与思维签名透传`,
        ...Array.from(
            { length: 190 },
            (_, i) => `src/server/module_${i}.ts\n  ${10 + i}: // 中文索引命中记录 #${i} 路径=D:\\billion-context\\billion-context-patched\\src\\server\\module_${i}.ts ${"命中详情".repeat(10)}`,
        ),
    ].join("\n");

    const zhBuildError = [
        "正在执行 Windows TypeScript 增量检查...",
        ...Array.from({ length: 120 }, (_, i) => `> 编译模块 src\\server\\worker_${i}.ts ... 完成`),
        `D:\\billion-context\\billion-context-patched\\src\\server\\prepare-google.ts(421,18): error TS2345: 类型不匹配`,
        "Command exited with code 1.",
    ].join("\n");

    const rawGoogleContents = [
        {
            role: "user",
            parts: [{ text: `请排查 ${winPathUpper} 的中文压缩与缓存命中抖动问题，先检索符号再核对构建报错。` }],
        },
        {
            role: "model",
            parts: [
                { thought: true, text: "先读取 prepare-google.ts 核对旧实现与 Windows 路径处理。" },
                {
                    thoughtSignature: "sig_g4_neon_win_zh_001",
                    functionCall: { id: "call_read_1", name: "read_file", args: { Path: winPathUpper } },
                },
            ],
        },
        {
            role: "user",
            parts: [{ functionResponse: { id: "call_read_1", name: "read_file", response: { output: srcContent } } }],
        },
        {
            role: "model",
            parts: [
                { thought: true, text: "使用 agyrs 并行检索全仓调用点。" },
                {
                    thoughtSignature: "sig_g4_neon_win_zh_002",
                    functionCall: {
                        id: "call_agyrs_1",
                        name: "mcp_agyrs_agyrs_batch_search",
                        args: { cwd: "D:\\billion-context\\billion-context-patched", queries: [{ type: "text", pattern: "prepareGoogleRequest" }] },
                    },
                },
            ],
        },
        {
            role: "user",
            parts: [{ functionResponse: { id: "call_agyrs_1", name: "mcp_agyrs_agyrs_batch_search", response: { output: agyrsSearchOutput } } }],
        },
        {
            role: "model",
            parts: [
                { thought: true, text: "验证当前类型检查报错位置。" },
                {
                    thoughtSignature: "sig_g4_neon_win_zh_003",
                    functionCall: { id: "call_err_1", name: "run_command", args: { CommandLine: "npm run typecheck" } },
                },
            ],
        },
        {
            role: "user",
            parts: [{ functionResponse: { id: "call_err_1", name: "run_command", response: { output: zhBuildError } } }],
        },
        {
            role: "model",
            parts: [
                { thought: true, text: "再次读取同一文件（小写盘符正斜杠路径）核对最新内容。" },
                {
                    thoughtSignature: "sig_g4_neon_win_zh_004",
                    functionCall: { id: "call_read_2", name: "read_file", args: { Path: winPathLowerSlash } },
                },
            ],
        },
        {
            role: "user",
            parts: [{ functionResponse: { id: "call_read_2", name: "read_file", response: { output: srcContent } } }],
        },
        {
            role: "model",
            parts: [{ text: "已定位到 prepare-google.ts:421 的 TS2345 报错，准备修复。" }],
        },
    ];
    const rawMessages: BiliMessage[] = googleToCore({ contents: rawGoogleContents }).msgs;
    const refByRaw: Record<string, string> = {};
    rawMessages.forEach((m, idx) => {
        refByRaw[m.id] = `m${String(idx + 1).padStart(5, "0")}`;
    });
    const agyrsMsg = rawMessages.find((m) => m.contentType === "tool-result" && m.toolCallId === "call_agyrs_1")!;
    const errMsg = rawMessages.find((m) => m.contentType === "tool-result" && m.toolCallId === "call_err_1")!;
    const read1Msg = rawMessages.find((m) => m.contentType === "tool-result" && m.toolCallId === "call_read_1")!;
    const read2Msg = rawMessages.find((m) => m.contentType === "tool-result" && m.toolCallId === "call_read_2")!;
    const agyrsRef = refByRaw[agyrsMsg.id]!;

    const rawTokens = totalTokens(rawMessages);

    // Stage 1: CCR — archive large agyrs output while exempting build error and excluding read_file
    const ccrCfg: CcrConfig = {
        enabled: true,
        toolName: "acp_retrieve",
        minToolTokens: 1500,
        excludeTools: ["read_file"],
        maxHeadChars: 160,
        exemptErrors: true,
        previewMode: "structured",
        maxPreviewChars: 600,
        maxPreviewLines: 12,
    };
    const ccrRes = storeLargeResults({
        messages: rawMessages,
        store: createContentStore(),
        state: makeStateWithRefs(refByRaw),
        config: { ...defaultConfig(512_000), ccr: ccrCfg },
        countTokens: defaultCountTokens,
    });
    const afterCcrTokens = totalTokens(ccrRes.messages);
    const ccrSavedTokens = rawTokens - afterCcrTokens;

    const agyrsAfterCcr = ccrRes.messages.find((m) => m.id === agyrsMsg.id)?.text ?? "";
    if (!isStoredPlaceholderText(agyrsAfterCcr)) {
        failures.push("CCR did not archive large mcp_agyrs_agyrs_batch_search output");
    }
    const errAfterCcr = ccrRes.messages.find((m) => m.id === errMsg.id)?.text ?? "";
    const errPreserved = !isStoredPlaceholderText(errAfterCcr) && errAfterCcr.includes("error TS2345");
    if (!errPreserved) {
        failures.push("CCR failed to exempt Chinese/Windows TypeScript build error");
    }

    const previewFacts = ["prepareGoogleRequest", "prepare-google.ts"];
    const previewFactsRetained = previewFacts.filter((k) => agyrsAfterCcr.includes(k)).length;
    if (previewFactsRetained < previewFacts.length) {
        failures.push(`agyrs structured preview missed ${previewFacts.length - previewFactsRetained} expected anchor(s)`);
    }

    // Stage 2: IngestClean on live-zone messages
    const cleanRes = applyLiveZoneIngestClean(ccrRes.messages as BiliMessage[], {
        config: { enabled: true, redactSecrets: true, minChars: 400, minSavedChars: 64, minSavedRatio: 0.05 },
        ledger: createIngestCleanLedger(),
    });
    const afterCleanTokens = totalTokens(cleanRes.messages);
    const ingestCleanSavedTokens = afterCcrTokens - afterCleanTokens;

    // Stage 3: BatchPrune dedupReads across Windows case/slash path variants on fold piggyback
    const bpCfg: Partial<BatchPruneConfig> = {
        enabled: true,
        dedupReads: true,
        dedupCommands: true,
        purgeErrorInputs: true,
        shedOldMedia: true,
        minSavingsTokens: 100,
        minCooldownTurns: 0,
        horizonTurns: 6,
    };
    const bpRes = applyBatchPrunePass(cleanRes.messages, {
        config: bpCfg,
        ledger: createBatchPruneLedger(),
        foldJustCommitted: true,
        nowMs: 1_760_000_000_000,
        refByRawId: refByRaw,
        contentStore: ccrRes.store,
        allowCcrArchive: true,
        retrieveToolName: "acp_retrieve",
        modelContextLimit: 512_000,
        currentTokens: afterCleanTokens,
    });
    const finalTokens = totalTokens(bpRes.messages);
    const batchPruneSavedTokens = afterCleanTokens - finalTokens;
    const store = bpRes.contentStore ?? ccrRes.store;

    if (bpRes.committedNow === 0) {
        failures.push("BatchPrune dedupReads failed to deduplicate Windows case/slash variant read_file");
    }
    const oldReadText = bpRes.messages.find((m) => m.id === read1Msg.id)?.text ?? "";
    const latestReadText = bpRes.messages.find((m) => m.id === read2Msg.id)?.text ?? "";
    if (oldReadText.length >= latestReadText.length) {
        failures.push("Earlier Windows read_file was not superseded by later case/slash variant");
    }

    // Stage 4: Gemini 4 thoughtSignature & thought preservation + byte-stable wire replay
    const wire1 = JSON.stringify(coreToGoogle(bpRes.messages));
    const replayBp = replayBatchPruneCommitted(cleanRes.messages, bpRes.ledger);
    const wire2 = JSON.stringify(coreToGoogle(replayBp.messages));
    const expectedSigs = [
        "sig_g4_neon_win_zh_001",
        "sig_g4_neon_win_zh_002",
        "sig_g4_neon_win_zh_003",
        "sig_g4_neon_win_zh_004",
    ];
    for (const sig of expectedSigs) {
        if (!wire1.includes(sig)) failures.push(`Gemini 4 thoughtSignature lost on Google wire: ${sig}`);
    }
    if (!wire1.includes('"thought":true')) {
        failures.push("Gemini 4 thought part lost on Google wire");
    }
    const prefixMatches = wire1 === wire2 ? 1 : 0;
    if (prefixMatches !== 1) {
        failures.push("Google wire output with Gemini 4 thoughtSignatures drifted on replay");
    }

    // Stage 5: Lossless recovery + regex slicing on archived agyrs output
    const archivedCheck = retrieveByRef(store, agyrsRef);
    const losslessOk = archivedCheck.ok && sha256(archivedCheck.text) === sha256(agyrsSearchOutput);
    if (!losslessOk) failures.push("Lossless SHA-256 recovery failed for archived agyrs search output");

    const fullRet = applyRetrieve({ store, ref: agyrsRef, inlineTokenLimit: 100_000 });
    const slicedRet = applyRetrieve({ store, ref: agyrsRef, pattern: "prepareGoogleRequest", maxLines: 10 });
    const costs = retrieveCosts(fullRet, slicedRet, "prepareGoogleRequest", failures);
    if (costs.slicedRetrieveTokens === null) {
        failures.push("Sliced acp_retrieve on agyrs search output failed");
    }
    const finalError = bpRes.messages.find(m => m.id === errMsg.id)?.text ?? "";
    const errors = errorFidelity(errPreserved, zhBuildError, finalError, ["error TS2345", "Command exited with code 1."], failures);

    // Stage 6: Chinese relative date grounding + anchored summary audit
    const goodSummary =
        "Session Intent: 排查 D:\\billion-context\\billion-context-patched\\src\\server\\prepare-google.ts 中文缓存抖动与构建报错 (m00001)。\n" +
        "Files & Symbols Touched: src/server/prepare-google.ts (prepareGoogleRequest), mcp_agyrs_agyrs_batch_search。\n" +
        "Verification & Errors: 昨天复现 error TS2345 (Command exited with code 1.)，今天确认 Windows 路径去重与 thoughtSignature 保留。";
    const grounded = groundRelativeDates(goodSummary, "2026-12-15");
    const expectedDates = ["昨天 (2026-12-14)", "今天 (2026-12-15)"];
    const groundedHits = expectedDates.filter((d) => grounded.text.includes(d)).length;
    if (groundedHits < expectedDates.length) {
        failures.push("Chinese relative date grounding missed expected tokens in Windows E2E summary");
    }
    const knownRefs = new Set(Object.values(refByRaw));
    const goodAudit = auditCompressedBlock("b1", grounded.text, rawMessages, {
        config: { enabled: true, mode: "strict", minSourceTokens: 200 },
        knownRefs,
        sourceTokens: rawTokens,
    });
    const goodFp = goodAudit.findings.length > 0 ? 1 : 0;
    if (goodFp > 0) {
        failures.push(`Good Chinese/Windows summary falsely flagged: ${goodAudit.findings.map((f) => f.code).join(", ")}`);
    }
    const badAudit = auditCompressedBlock("b2", "完成了几项检查并确认一切顺利 (m00001)。", rawMessages, {
        config: { enabled: true, mode: "strict", minSourceTokens: 200 },
        knownRefs,
        sourceTokens: rawTokens,
    });
    const badDetected = badAudit.findings.some((f) => f.code === "missing_paths" || f.code === "missing_error_signal") ? 1 : 0;
    if (badDetected === 0) {
        failures.push("Audit missed swallowed Windows paths / error signal in bad Chinese summary");
    }

    return scenarioResult({
        id: "antigravity-windows-zh-e2e",
        title: "Antigravity Windows ZH E2E (Windows Paths + agyrs + Gemini 4 thoughtSignature)",
        durationMs: performance.now() - t0,
        failures,
        efficiency: { rawTokens, finalTokens, stages: { ingestCleanSavedTokens, ccrSavedTokens, batchPruneSavedTokens } },
        cacheStability: { prefixByteChecks: 1, prefixByteMatches: prefixMatches },
        fidelity: {
            ...errors,
            previewFactsTotal: previewFacts.length, previewFactsRetained,
            relativeDatesTotal: expectedDates.length, relativeDatesGrounded: groundedHits,
            auditBadCasesTotal: 1, auditBadCasesDetected: badDetected,
            auditGoodCasesTotal: 1, auditGoodCasesFalsePositive: goodFp,
        },
        recovery: { archivedItemsTotal: 1, losslessExactMatches: Number(losslessOk), rawExactMatches: Number(losslessOk), ...costs },
    });
}

function runPrefetch(): ScenarioResult {
    const t0 = performance.now();
    const prefetch = evaluatePrefetch(prefetchFixture);
    const failures: string[] = [];
    const { turns, readTurns, demandBytes, ranked1, ranked3, recent1, recent3 } = prefetch;
    if (turns !== 9 || readTurns !== 8 || demandBytes !== 22_272) failures.push("Prefetch replay changed turn or byte accounting");
    if (ranked1.hitTurns < 5 || ranked3.hitTurns < 6) failures.push("Prefetch lost a phrase, identifier or path match");
    if (recent1.hitTurns !== 2 || recent3.hitTurns !== 4) failures.push("Recency baseline lost version order");
    for (const score of [ranked1, ranked3, recent1, recent3]) {
        if (score.prefetchedBytes + score.missedBytes !== demandBytes + score.wastedBytes) failures.push("Unbalanced prefetch bytes");
    }
    return scenarioResult({
        id: "prefetch", title: "Synthetic archive prefetch", durationMs: performance.now() - t0, failures, prefetch,
    });
}

function runStateTracking(): ScenarioResult {
    const start = performance.now();
    const { failures, ...stateTracking } = evaluateStateTracking();
    return scenarioResult({
        id: "state-tracking", title: "Cross-fold decision tracking", durationMs: performance.now() - start, failures, stateTracking,
    });
}

export const ALL_SCENARIOS: ReadonlyArray<{ id: string; run: () => ScenarioResult }> = [
    { id: "debug-crash-loop", run: runDebugCrashLoop },
    { id: "refactor-multi-file", run: runRefactorMultiFile },
    { id: "security-and-time-hygiene", run: runSecurityAndTimeHygiene },
    { id: "compress-audit-adversarial", run: runCompressAuditAdversarial },
    { id: "long-session-cache-amortization", run: runLongSessionCacheAmortization },
    { id: "antigravity-v1internal-hotpaths", run: runAntigravityHotpaths },
    { id: "antigravity-windows-zh-e2e", run: runAntigravityWindowsZhE2e },
    { id: "prefetch", run: runPrefetch },
    { id: "state-tracking", run: runStateTracking },
];
