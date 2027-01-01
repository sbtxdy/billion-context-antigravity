import assert from "node:assert/strict";
import test from "node:test";
import type { ContextFeedbackSummary } from "../src/context-feedback.ts";
import { buildSessionReportMd } from "../src/web/report.ts";
import { runWebClient, waitFor } from "./web-trajectory-harness.ts";

const empty = { saved: 0, returned: 0, net: 0 };
async function render(adaptive: ContextFeedbackSummary["adaptive"], withHistory = false, retry?: ContextFeedbackSummary["retry"]) {
    const contextFeedback: ContextFeedbackSummary = {
        effectiveReads: 0, toolWindow: 256, tools: [], adaptive, retry,
        layers: { ccr: withHistory ? { saved: 90, returned: 60, net: 30 } : empty, prune: empty, fold: empty },
    };
    const detail = { id: "adaptive", protocol: "google", contextFeedback };
    const { els } = runWebClient({
        hash: "#/session/adaptive",
        fetchImpl: async (url) => url.includes("/sessions/adaptive/detail")
            ? { ok: true, status: 200, json: async () => detail }
            : { ok: false, status: 404, json: async () => ({}) },
    });
    const html = () => els.get("session-detail-view")?.innerHTML ?? "";
    await waitFor(() => html().includes("sessrpt-md"));
    return [html(), buildSessionReportMd(detail)];
}

test("retry-only cycles distinguish reported zero from missing token counts on the dashboard and in Markdown", async () => {
    for (const result of await render(undefined, false, { attempts: 2, inputSamples: 1, input: 0, outputSamples: 0, output: 0 })) {
        assert.match(result, /流式自动重试 2 次，额外输入 0（1 次上报），输出 暂无样本（0 次上报）/);
        assert.doesNotMatch(result, /undefined|NaN|det\.feedback/);
    }
});

test("observation displays separate command and prune projections alongside the measured cycle", async () => {
    const sample = {
        mode: "observe" as const, usageSamples: 12, usageWindow: 16, warmRun: 7, shellSamples: 11, shellReused: 2,
        baseFloor: 10000, proposedFloor: 7500, baseHorizon: 6, proposedHorizon: 8, extraArchives: 3, extraSaved: 9134,
        prune: { baseline: 270, proposed: 411 }, command: "private-command",
    };
    for (const body of await render(sample, true)) {
        assert.match(body, /当前压缩周期/);
        assert.match(body, /最近一次自适应评估/);
        assert.match(body, /仅观测 · 未应用建议/);
        assert.match(body, /缓存可测请求 12\/16 · 连续热缓存 7 次 · 命令归档复用 2\/11/);
        assert.match(body, /命令归档门槛（token）.*?10000.*?7500/);
        assert.match(body, /批量剪枝预计复用轮数.*?6.*?8/);
        assert.match(body, /批量剪枝首轮预计减量（token）.*?270.*?411/);
        assert.match(body, /额外归档 3 条命令输出，净减约 9134 token/);
        assert.doesNotMatch(body, /private-command|det\.adapt_|自适应已启用|9545/);
    }
});

test("active mode at cold start retains baseline values and hides unavailable projections", async () => {
    for (const body of await render({
        mode: "active", usageSamples: 0, usageWindow: 0, warmRun: 0, shellSamples: 0, shellReused: 0,
        baseFloor: 8000, proposedFloor: 8000, baseHorizon: 5, proposedHorizon: 5, extraArchives: 0, extraSaved: 0,
    })) {
        assert.match(body, /自适应已启用/);
        assert.match(body, /缓存可测请求 暂无样本/);
        assert.match(body, /命令归档复用 暂无样本/);
        assert.match(body, /命令归档门槛（token）.*?8000.*?8000/);
        assert.match(body, /样本不足时沿用基准值/);
        assert.doesNotMatch(body, /当前压缩周期|仅观测|批量剪枝首轮预计减量|命令预览回读|0\/0|NaN/);
    }
});

test("command preview feedback distinguishes advice from the actual policy and counts requests", async () => {
    const baseline = {
        usageSamples: 12, usageWindow: 16, warmRun: 7, shellSamples: 11, shellReused: 2,
        baseFloor: 10000, proposedFloor: 10000, baseHorizon: 6, proposedHorizon: 6, extraArchives: 0, extraSaved: 0,
    };
    for (const [mode, pause, action] of [
        ["observe", true, "建议暂缓额外命令预览"],
        ["active", true, "本轮已暂缓额外命令预览"],
        ["observe", false, "建议保留额外命令预览"],
        ["active", false, "本轮允许额外命令预览"],
    ] as const) {
        const commandPreviews = { samples: 4, reused: pause ? 3 : 0, pause, text: "private-command" };
        for (const body of await render({ ...baseline, mode, commandPreviews })) {
            assert.ok(body.includes("命令预览回读 " + commandPreviews.reused + "/4（按请求统计） · " + action));
            assert.match(body, /命令归档复用 2\/11/);
            if (mode === "observe") assert.doesNotMatch(body, /本轮已暂缓|本轮允许/);
            assert.doesNotMatch(body, /private-command|det\.adapt_|undefined|NaN/);
        }
    }
    const commandPreviews = { samples: 0, reused: 0, pause: false };
    for (const body of await render({ ...baseline, mode: "active", commandPreviews })) {
        assert.doesNotMatch(body, /命令预览回读|额外命令预览|0\/0/);
    }
});
