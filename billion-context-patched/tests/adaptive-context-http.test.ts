import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import type { GoogleContent } from "acp-kernel/wire";
import { loadOptions } from "../src/config.ts";
import { contextFeedbackSummary } from "../src/context-feedback.ts";
import { _resetStoreForTest, _setStoreForTest, SessionStore } from "../src/persist.ts";
import { _resetForTest as resetRegistry, _setForTest as setRegistry } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { _resetSessionsForTest, closeSessionStorage, getSession } from "../src/session.ts";
import { closeServers } from "./server-close-guard.ts";

const model = "gemini-4-neon-high";
const otherModel = "claude-sonnet-4-6";
const baseFloor = 1250;

function appendCommand(contents: GoogleContent[], id: string, size: number) {
    const output = `Command exited with code 0.\n\n${id}\n${"sample ".repeat(size)}\nlast-line-${id}`;
    const name = "run_command";
    contents.push(
        { role: "model", parts: [{ functionCall: { id, name, args: { CommandLine: "example " + id } }, thoughtSignature: "sig_" + id }] },
        { role: "user", parts: [{ functionResponse: { id, name, response: { output } } }] },
    );
    return output;
}

function resultFor(contents: GoogleContent[], id: string) {
    const part = contents.flatMap(c => c.parts).find(p => p.functionResponse?.id === id);
    assert.ok(part?.functionResponse, `missing command output for ${id}`);
    return JSON.stringify(part.functionResponse.response);
}

for (const mode of ["observe", "active"] as const) {
    test(`v1internal agent ${mode} learns from accepted SSE usage and keeps the previous prefix intact`, async t => {
        setRegistry({});
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ enabled: false }));
        const requests: GoogleContent[][] = [];
        const upstream = http.createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(chunk);
            const data = Buffer.concat(chunks);
            const wire = req.headers["content-encoding"] === "gzip" ? gunzipSync(data) : data;
            requests.push(JSON.parse(wire.toString("utf8")).request.contents);
            const capped = requests.length === 10;
            const response = {
                candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: capped ? "MAX_TOKENS" : "STOP" }],
                ...(capped ? { continuationToken: "test-continuation" } : {}),
                usageMetadata: { promptTokenCount: 10000, cachedContentTokenCount: 9800, candidatesTokenCount: 3 },
            };
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(`data: ${JSON.stringify({ response })}\n\n`);
        });
        const servers = [upstream];
        t.after(async () => {
            await closeServers(servers, "adaptive context");
            await closeSessionStorage();
            _resetStoreForTest();
            _resetSessionsForTest();
            resetRegistry();
        });
        upstream.listen(0, "127.0.0.1");
        await once(upstream, "listening");
        const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
        const opts = loadOptions({});
        const proxy = await startServer({
            ...opts, host: "127.0.0.1", port: 0, upstream: origin,
            log: false, logFile: "off", autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false,
            routes: { [origin]: { models: { [model]: { context: 512000, output: 65536 }, [otherModel]: { context: 840000, output: 65536 } } } },
            compress: {
                ...opts.compress, injectTool: true, injectNudge: false, adaptiveContext: mode,
                ccr: { enabled: true, minToolTokens: baseFloor, previewMode: "structured", exemptErrors: true },
                batchPrune: { enabled: true, horizonTurns: 6, dedupCommands: false },
            },
        });
        servers.push(proxy);
        if (!proxy.listening) await once(proxy, "listening");
        const port = (proxy.address() as { port: number }).port;
        const id = randomUUID();
        const contents: GoogleContent[] = [{ role: "user", parts: [{ text: "Check these command outputs." }] }];
        const feedback = () => contextFeedbackSummary(getSession(id).metadata);
        const send = async (selectedModel = model, continuationToken?: string) => {
            const before = requests.length;
            const r = await fetch(`http://127.0.0.1:${port}/bili/${origin}/v1internal:streamGenerateContent?alt=sse`, {
                method: "POST", headers: { "content-type": "application/json", "user-agent": "antigravity/2.0" },
                body: JSON.stringify({
                    project: "test-project", requestId: `agent/${id}`, model: selectedModel, requestType: "agent", userAgent: "antigravity",
                    continuationToken,
                    request: {
                        contents,
                        systemInstruction: { parts: [{ text: `<user_information>\nConversation ID: ${id}\n</user_information>` }] },
                        tools: [{ functionDeclarations: [{ name: "run_command", description: "Run", parameters: { type: "OBJECT", properties: {} } }] }],
                    },
                }),
            });
            const sse = await r.text();
            assert.equal(r.status, 200, sse);
            assert.match(sse, before === 9 ? /test-continuation/ : /STOP/);
            assert.equal(requests.length, before + 1);
            return requests[before]!;
        };

        // Same size as the future candidate. It must stay inline when the
        // lower floor eventually becomes available for new commands.
        appendCommand(contents, "early", 650);
        for (let i = 0; i < 8; i++) {
            const key = `large-${i}`;
            appendCommand(contents, key, 900);
            assert.match(resultFor(await send(), key), /acp-stored/);
        }
        assert.equal(feedback()?.tools[0]?.archived, 8);
        const old = resultFor(requests[0]!, "early");
        assert.doesNotMatch(old, /acp-stored/);
        const candidate = appendCommand(contents, "candidate", 650);
        const trial = await send();
        const summary = feedback()!;
        const assessment = summary.adaptive;
        assert.ok(assessment, JSON.stringify(summary));
        assert.equal(assessment.mode, mode);
        assert.equal(assessment.usageSamples, 8);
        assert.equal(assessment.extraArchives, 1, JSON.stringify(assessment));
        assert.ok(assessment.extraSaved > 0 && assessment.proposedFloor < baseFloor);
        assert.equal(resultFor(trial, "early"), old);
        const projected = resultFor(trial, "candidate");
        if (mode === "observe") {
            assert.ok(projected.includes(JSON.stringify(candidate).slice(1, -1)));
            assert.doesNotMatch(projected, /acp-stored/);
        } else {
            assert.match(projected, /acp-stored/);
            assert.ok(projected.length < candidate.length / 2);
        }
        assert.equal(summary.tools[0]?.archived, mode === "active" ? 9 : 8);
        assert.deepEqual(await send(), trial, "resending the same history must not reclassify old output");
        assert.deepEqual(feedback(), summary);
        assert.deepEqual(await send(model, "test-continuation"), trial, "continuations must replay the prior projection");
        assert.deepEqual(feedback(), summary);
        appendCommand(contents, "after-switch", 650);
        const switched = await send(otherModel);
        assert.doesNotMatch(resultFor(switched, "after-switch"), /acp-stored/, "Claude cannot inherit the warm Gemini usage samples");
        assert.equal(resultFor(switched, "candidate"), projected);
        assert.deepEqual(feedback()?.tools, summary.tools);
    });
}
