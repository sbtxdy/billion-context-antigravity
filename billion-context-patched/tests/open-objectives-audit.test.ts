import assert from "node:assert/strict";
import { test } from "node:test";
import {
    assignRefs, createCore, defaultConfig, emptyRefMap, summaryMessageId, type CompressionBlock, type CoreMessage,
} from "acp-kernel";
import { auditCompressedBatch, auditCompressedBlock, formatAuditLogSummary, formatAuditReceipt } from "../src/compress-audit.js";
import { applyCompressSettings } from "../src/compress-settings.js";
import { parseCompressInput } from "../src/compress-tool.js";
import { createSession } from "../src/session.js";
import { applyRanges } from "../src/stream.js";

const distilled = "The earlier work was distilled into a shorter history.";
const config = { enabled: true, mode: "strict" } as const;
function missing(sources: string[], summary = distilled) {
    const result = auditCompressedBlock("b3", summary, [], { consumedSummaries: sources, config });
    return result.findings.find(f => f.code === "missing_open_objectives")?.details ?? [];
}

test("strict audit still only warns on dropped objectives and exposes no objective prose", () => {
    const source = "Open objectives: confirm workspace private/folder/file.ts token=EXAMPLE_TOKEN (m00746)";
    const report = auditCompressedBlock("b9", distilled, [], { config, consumedSummaries: [source, source] });
    assert.equal(report.passed, true);
    assert.equal(report.warningCount, 1);
    assert.equal(report.criticalCount, 0);
    assert.equal(report.findings[0]?.severity, "warn");
    const log = formatAuditLogSummary([report]);
    const receipt = formatAuditReceipt([report]);
    assert.match(log, /warn:missing_open_objectives/);
    assert.doesNotMatch(log, /m00746/);
    assert.match(receipt, /m00746/);
    assert.doesNotMatch(log + receipt + JSON.stringify(report), /workspace|private|folder|file\.ts|EXAMPLE_TOKEN/);
    assert.equal(auditCompressedBlock("b9", "TODO", [], { config, consumedSummaries: [source] }).passed, false);
});

test("Chinese and English headings, numbered lists and padded refs carry across tiers", () => {
    const source = "## **Open Objectives / Next Steps**\n- [ ] first (m001)\n2. second [m002]\n3. third m123456\n## Notes\n- read m999";
    assert.deepEqual(missing([source], "【未完成目标】\n1、第一项 m00001\n- 第二项 m00002"), ["m123456"]);
    assert.deepEqual(missing(["**待完成目标：** 测试 m002；发版 m003"], "Open objectives: verify (m002); ship (m003)"), []);
    assert.deepEqual(missing(["## 待办目标\n人工确认切换 (m004)"]), ["m00004"]);
    assert.deepEqual(missing(["- Open objectives: test m007\n- Files: read m008"]), ["m00007"]);
    assert.deepEqual(missing(["Open objectives: test m001"], "Historical citation m001 was present in the transcript."), ["m00001"]);
    assert.deepEqual(missing(["Open objectives: test m001"], "已取消：测试 (m001)，用户改变了要求。"), []);
});

test("blank-separated lists and sibling slots do not leak into an objective section", () => {
    assert.deepEqual(missing(["## Open Objectives\n- first m001\n\n- unrelated note m002"]), ["m00001"]);
    assert.deepEqual(missing(["- Open Objectives / Next Steps:\n  - first m001\n- Decisions: moved m002\n- detail m003"]), ["m00001"]);
    assert.deepEqual(missing(["## 未完成目标\n\n- 修复 m001\n- 决策：已切换 m002"]), ["m00001"]);
    assert.deepEqual(missing(["- Open Objectives:\n  - Decisions: design a menu m001\n- Files: docs (m002)"]), ["m00001"]);
});

test("objective labels containing colons retain the section and later siblings", () => {
    const open = "## Open Objectives\n- **Auth**: fix refresh (m001)\n- 任务2：更新缓存 (m002)\n- finish docs m003";
    assert.deepEqual(missing([open]), ["m00001", "m00002", "m00003"]);
    assert.deepEqual(missing([open, "## 已完成目标\n- 任务2：更新缓存 (m002)\n- finish docs m003"]), ["m00001"]);
});

test("a T3 objective in the canonical still-open form carries the same obligation", () => {
    const item = '- "Objective (m00746) — eight-arm runner refactor, still open"';
    assert.deepEqual(missing([item]), ["m00746"]);
    assert.deepEqual(missing(["Open objectives: refactor (m00746)"], item), []);
    assert.deepEqual(missing([item, "Completed: refactor (m00746)"]), []);
    assert.deepEqual(missing(["## Open Objectives\n" + item + "\n- fix tests (m001)"]), ["m00746", "m00001"]);
    assert.deepEqual(missing(["Objective (m00746) — historical reference"]), []);
});

test("only a later affirmative status attached to the same ref closes a source objective", () => {
    const source = "Open objectives: deploy (m001), migrate (m002), measure (m003), review (m004)";
    const progress = "m001 superseded by m002. m003 已完成，m004 not yet completed. DONE";
    assert.deepEqual(missing([source, progress]), ["m00002", "m00004"]);
    assert.deepEqual(missing([source, "m001 被 m002 替代；m003 已取消；m004 尚未完成"]), ["m00002", "m00004"]);
    assert.deepEqual(missing([source, "DONE\nAll checks completed. Worker cancelled (m999)."]), ["m00001", "m00002", "m00003", "m00004"]);
    assert.deepEqual(missing(["m001 completed", "Open objectives: run again m001"]), ["m00001"]);
    assert.deepEqual(missing([source, "### Completed objectives\n- m001\n- m002\nCancelled: m003\n- [x] review m004"]), []);
});

test("unattributed prose, quotes, code examples and raw tool results cannot create objectives", () => {
    const source = "Past mention m002\n> Open objectives: quoted m003\n~~~\nOpen objectives: example m004\n~~~\n未完成目标：无引用\n- invalid m00000, xm005, m006_suffix";
    assert.deepEqual(missing([source]), []);
    const raw: CoreMessage = { id: "c", role: "tool", contentType: "tool-result", text: "Open objectives: tool m007" };
    assert.equal(auditCompressedBlock("b1", distilled, [raw], { config }).warningCount, 0);
});

function block(blockId: string, summary: string, directBlockIds: string[] = []): CompressionBlock {
    return {
        blockId, summary, directBlockIds, tier: 1, runId: "r1", effectiveMessageIds: [blockId + "-raw"],
        directMessageIds: [], active: false, compressedTokens: 20, createdAt: 1, survivedCount: 0, generation: "young",
    };
}

test("batch audits only directly consumed summaries in transcript order, even after children became inactive", () => {
    const old = block("b1", "Open objectives: already omitted in the past m001");
    const later = { ...block("b2", "Completed: build m002"), tier: 2 as const };
    const early = { ...block("b3", "Open objectives: build m002, ship m003", ["b1"]), tier: 2 as const };
    const unrelated = block("b4", "Open objectives: separate m004");
    const merged = { ...block("b5", distilled, ["b2", "b3"]), tier: 3 as const, active: true };
    const sourceMessages: CoreMessage[] = [summaryMessageId("b3"), "b2-raw"].map(id => ({
        id, role: "assistant", contentType: "text", text: "",
    }));
    const reports = auditCompressedBatch([{ ...merged, coveredMsgs: [] }, { ...unrelated, coveredMsgs: [] }], {
        config, blocks: [old, later, early, unrelated, merged], sourceMessages,
    });
    assert.deepEqual(reports[0]?.findings[0]?.details, ["m00003"]);
    assert.equal(reports[1]?.warningCount, 0);
});

test("applyRanges commits a T2 merge under strict audit and warns only for the omitted live objective", () => {
    const base = defaultConfig(200_000, { preserveRecentMessages: 4, preserveRecentTokens: 0 });
    const settings = applyCompressSettings(base, 200_000, { compressAudit: config });
    const source = "Earlier phase covered refactoring and minimal validation. ".repeat(12);
    const goal = "Open objectives: finish the remaining milestone (m00005)";
    for (const scenario of ["omitted", "retained", "completed"]) {
        const messages: CoreMessage[] = Array.from({ length: 40 }, (_, i) => ({
            id: "r" + i, role: i % 2 ? "assistant" : "user", contentType: "text",
            text: "Discussion of implementation details. ".repeat(40) + i,
        }));
        const session = createSession("objective-audit-" + scenario);
        session.state.messageRefs = assignRefs(messages, { existing: emptyRefMap(), nextIndex: 0 }).map;
        const logs: string[] = [];
        const ctx = { core: createCore(), config: settings, messages, session, log: (m: string) => logs.push(m) };
        const fold = (startId: string, endId: string, summary: string) =>
            applyRanges(parseCompressInput({ content: [{ startId, endId, summary }] }), ctx);
        const later = scenario === "completed" ? "Completed: milestone (m00005)" : "DONE: other goal (m00015)";
        const first = fold("m00001", "m00010", source + "\n" + goal);
        const second = fold("m00011", "m00020", source + "\n" + later);
        for (const res of [first, second]) {
            assert.equal(res.outcome, "applied");
            assert.doesNotMatch(res.text, /missing_open_objectives/);
        }
        const merged = fold("b1", "b2", scenario === "retained" ? distilled + "\n" + goal : distilled);
        assert.equal(merged.outcome, "applied");
        const parent = session.state.blocks.find(b => b.active);
        assert.equal(parent?.tier, 2);
        assert.deepEqual(parent?.directBlockIds, ["b1", "b2"]);
        const warned = scenario === "omitted";
        assert.equal(merged.text.includes("missing_open_objectives"), warned);
        assert.equal(logs.some(line => line.includes("warn:missing_open_objectives")), warned);
        assert.doesNotMatch(logs.join("\n"), /remaining milestone/);
    }
});
