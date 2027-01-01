import assert from "node:assert/strict";
import test from "node:test";
import { recordIngressArchive, type ContextFeedbackSummary } from "../src/context-feedback.ts";
import { getSession, _resetSessionsForTest } from "../src/session.ts";
import { buildSessionDetail } from "../src/web/sessions-data.ts";
import { buildSessionReportMd } from "../src/web/report.ts";
import { runWebClient, waitFor } from "./web-trajectory-harness.ts";

async function renderDetail(contextFeedback?: ContextFeedbackSummary) {
    const detail = { id: "feedback", protocol: "google", contextFeedback };
    const { els } = runWebClient({
        hash: "#/session/feedback",
        fetchImpl: async (url) => url.includes("/sessions/feedback/detail")
            ? { ok: true, status: 200, json: async () => detail }
            : { ok: false, status: 404, json: async () => ({}) },
    });
    const html = () => els.get("session-detail-view")?.innerHTML ?? "";
    await waitFor(() => html().includes("sessrpt-md"));
    return { html: html(), md: buildSessionReportMd(detail) };
}

test("dashboard and Markdown show only aggregate archive reuse and signed net reductions", async () => {
    const summary: ContextFeedbackSummary = {
        toolWindow: 48,
        effectiveReads: 4,
        tools: [
            { kind: "shell", reused: 1, archived: 3 },
            { kind: "read", reused: 0, archived: 2 },
            { kind: "search", reused: 0, archived: 0 },
        ],
        layers: {
            ccr: { saved: 420, returned: 100, net: 320 },
            prune: { saved: 500, returned: 0, net: 500 },
            fold: { saved: 130, returned: 150, net: -20 },
        },
    };
    const extra = { ...summary, internalId: "private-ref" };
    const { html, md } = await renderDetail(extra);
    for (const body of [html, md]) {
        assert.match(body, /有效回读 4 次/);
        assert.match(body, /最近最多 48 条 CCR 入站归档/);
        assert.match(body, /命令 33\.3%（1\/3）/);
        assert.match(body, /文件 0\.0%（0\/2）/);
        assert.doesNotMatch(body, /private-ref|det\.feedback_|（0\/0）/);
        assert.match(body, /净减量/);
    }
    assert.match(html, /模型折叠<\/td>.*?>-20<\/td>/);
    assert.match(md, /\| CCR 入站归档 \| 420 \| 100 \| 320 \|/);
    assert.match(md, /\| 批量剪枝 \| 500 \| 0 \| 500 \|/);
    assert.match(md, /\| 模型折叠 \| 130 \| 150 \| -20 \|/);
});

test("the session detail endpoint projects archive counts without exposing feedback source keys", async (t) => {
    t.after(() => _resetSessionsForTest());
    const session = getSession("feedback-detail", { protocol: "google" });
    const entry = { rawId: "private-source", command: "private-command", head: "private-head", hash: "a".repeat(64), chars: 400, tokens: 100, kind: "shell output" };
    recordIngressArchive(session.metadata, entry, "stub");
    const detail = await buildSessionDetail(session.id);
    assert.deepEqual(detail?.contextFeedback?.tools, [{ kind: "shell", archived: 1, reused: 0 }]);
    assert.doesNotMatch(JSON.stringify(detail?.contextFeedback), /private-|sources|recentReads/);
});

test("older session details without archive feedback keep both views free of empty estimates", async () => {
    const { html, md } = await renderDetail();
    for (const body of [html, md]) assert.doesNotMatch(body, /当前压缩周期|归档复用率|有效回读/);
});
