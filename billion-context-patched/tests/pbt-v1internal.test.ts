import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type http from "node:http";
import {
    extractConversationId,
    findV1Continuation,
    isV1InternalRequest,
    spliceV1ContinuationInner,
    stripV1ContinuationTokens,
    truncateV1ContentsForBudget,
    unwrapV1Internal,
    v1UnwrapStream,
    wrapV1Internal,
} from "../src/v1internal.ts";
import { installV1ResponseFramer } from "../src/server/relay.ts";

function makePrng(seedInit: number): () => number {
    let seed = seedInit >>> 0;
    return () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

class MockV1ServerResponse extends EventEmitter {
    public chunks: Buffer[] = [];
    public ended = false;
    public __biliKeepaliveBoundary = true;
    write(chunk?: unknown, a?: unknown, b?: unknown): boolean {
        const cb = typeof a === "function" ? a : typeof b === "function" ? b : undefined;
        if (chunk != null) {
            this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
        }
        if (cb) setImmediate(cb as () => void);
        return true;
    }
    end(chunk?: unknown, a?: unknown, b?: unknown): this {
        const hasChunk = chunk != null && typeof chunk !== "function";
        const cb = typeof chunk === "function" ? chunk : typeof a === "function" ? a : typeof b === "function" ? b : undefined;
        if (hasChunk) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8"));
        this.ended = true;
        if (cb) setImmediate(cb as () => void);
        return this;
    }
    rawBuffer(): Buffer {
        return Buffer.concat(this.chunks);
    }
}

test("PBT: wrapV1Internal/unwrapV1Internal roundtrip and installV1ResponseFramer arbitrary UTF-8 & CRLF splits", async () => {
    const rng = makePrng(0x711a0001);
    let roundtrips = 0;
    let keepaliveClearHits = 0;
    let keepalivePartialHits = 0;

    for (let trial = 0; trial < 80; trial++) {
        const uuid = `12345678-1234-4123-8123-${String(trial).padStart(12, "0")}`;
        const inner = {
            contents: [{ role: "user", parts: [{ text: `msg_${trial}_😀` }] }],
            systemInstruction: { parts: [{ text: `Conversation ID: ${uuid}` }] },
            sessionId: "-3750763034362895579",
            generationConfig: { maxOutputTokens: 1024 + trial },
        };
        const wrapped = wrapV1Internal(inner, { project: "p1", model: "gemini-4-argon", requestType: "agent" });
        assert.equal(isV1InternalRequest("/v1internal:streamGenerateContent", wrapped), true);
        const unwrapped = unwrapV1Internal(wrapped);
        assert.ok(unwrapped);
        assert.equal(extractConversationId(unwrapped.inner), uuid);

        // Frame SSE events across arbitrary byte cuts (splitting multibyte emojis & \r\n)
        const payload1 = `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: `hello_${trial}_🚀` }] } }] })}\r\n\r\n`;
        const payload2 = `: keepalive\r\ndata: ${JSON.stringify({ candidates: [{ finishReason: "STOP" }] })}\r\n\r\n`;
        const sseRaw = Buffer.from(payload1 + payload2, "utf8");

        const res = new MockV1ServerResponse();
        installV1ResponseFramer(res as unknown as http.ServerResponse);
        let off = 0;
        while (off < sseRaw.length) {
            const step = 1 + Math.floor(rng() * 11);
            const slice = sseRaw.subarray(off, Math.min(sseRaw.length, off + step));
            off += step;
            (res as unknown as { write: (c: Buffer) => boolean }).write(slice);
            if (res.__biliKeepaliveBoundary) keepaliveClearHits++;
            else keepalivePartialHits++;
        }
        await new Promise<void>((resolve) => {
            (res as unknown as { end: (cb: () => void) => void }).end(resolve);
        });
        assert.equal(res.ended, true);

        const framed = Buffer.concat([Buffer.from("\r\n  \r\n"), res.rawBuffer()]);
        const unwrappedStream = v1UnwrapStream(new ReadableStream<Uint8Array>({
            start(c) {
                for (let offset = 0; offset < framed.length;) {
                    const end = Math.min(framed.length, offset + (trial === 0 ? 1 : 1 + Math.floor(rng() * 9)));
                    c.enqueue(framed.subarray(offset, end));
                    offset = end;
                }
                c.close();
            },
        }));
        const reader = unwrappedStream.getReader();
        const outParts: string[] = [];
        const dec = new TextDecoder();
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            outParts.push(dec.decode(value, { stream: true }));
        }
        outParts.push(dec.decode());
        const finalSse = outParts.join("");
        assert.ok(finalSse.includes(`hello_${trial}_🚀`), `trial=${trial}: framed->unwrapped SSE lost text`);
        assert.ok(finalSse.includes("STOP"), `trial=${trial}: framed->unwrapped SSE lost terminal event`);
        roundtrips++;
    }

    assert.equal(roundtrips, 80);
    assert.ok(keepaliveClearHits >= 80, `expected >=80 clear keepalive boundary ticks, got ${keepaliveClearHits}`);
    assert.ok(keepalivePartialHits >= 80, `expected >=80 mid-frame keepalive boundary holds, got ${keepalivePartialHits}`);
});

test("PBT: truncateV1ContentsForBudget preserves anchor/role alternation/no orphan responses & model-specific signatures", () => {
    const rng = makePrng(0x711b0002);
    let geminiChecked = 0;
    let claudeChecked = 0;
    let geminiFitsHits = 0;
    let claudeFitsHits = 0;
    let truncatedHits = 0;
    let geminiSignedFcHits = 0;

    for (let trial = 0; trial < 80; trial++) {
        const isClaude = trial % 2 === 1;
        const model = isClaude ? "claude-opus-4-6-thinking" : "gemini-4-argon";
        const contents: Array<Record<string, unknown>> = [
            { role: "user", parts: [{ text: `Anchor instruction ${trial}` }] },
        ];
        const pairs = 4 + Math.floor(rng() * 5);
        for (let i = 0; i < pairs; i++) {
            const pad = "x".repeat(250 + Math.floor(rng() * 350));
            contents.push({
                role: "model",
                parts: [{ functionCall: { name: "bash", args: { cmd: `echo ${i} ${pad}` } } }],
            });
            contents.push({
                role: "user",
                parts: [{ functionResponse: { name: "bash", response: { out: `ok ${i} ${pad}` } } }],
            });
            contents.push({
                role: "model",
                parts: [{ text: `Model note ${i} ${pad}` }],
            });
            contents.push({
                role: "user",
                parts: [{ text: `User turn ${i} ${pad}` }],
            });
        }

        const budget = 350 + Math.floor(rng() * 1400);
        const res = truncateV1ContentsForBudget(contents, budget, { model });
        if (res.truncated) truncatedHits++;
        if (res.fits) {
            if (isClaude) claudeFitsHits++;
            else geminiFitsHits++;
            // Invariant 1: Anchor stays at index 0
            assert.deepEqual(res.contents[0], contents[0], `trial=${trial}: anchor must remain at index 0`);
            // Invariant 2: No consecutive same-role turns at the join or anywhere inside
            for (let j = 1; j < res.contents.length; j++) {
                assert.notEqual(
                    res.contents[j]!.role,
                    res.contents[j - 1]!.role,
                    `trial=${trial}: consecutive same-role at idx ${j - 1}..${j}`,
                );
                // Invariant 3: No orphaned functionResponse after user/missing model functionCall
                const parts = res.contents[j]!.parts as Array<Record<string, unknown>>;
                const hasFr = parts.some((p) => p.functionResponse !== undefined);
                if (hasFr) {
                    const prevParts = res.contents[j - 1]!.parts as Array<Record<string, unknown>>;
                    assert.equal(res.contents[j - 1]!.role, "model", `trial=${trial}: functionResponse must follow model`);
                    assert.ok(prevParts.some((p) => p.functionCall !== undefined), `trial=${trial}: functionResponse must follow functionCall`);
                }
            }
            // Invariant 4: Gemini signs surviving model functionCalls; Claude never gets Gemini bypass signature
            for (const entry of res.contents) {
                if (entry.role !== "model" || !Array.isArray(entry.parts)) continue;
                for (const p of entry.parts as Array<Record<string, unknown>>) {
                    if (p.functionCall === undefined) continue;
                    if (isClaude) {
                        assert.equal(p.thoughtSignature, undefined, `trial=${trial}: Claude must NOT get Gemini signature`);
                    } else if (res.truncated) {
                        assert.ok(typeof p.thoughtSignature === "string" && p.thoughtSignature.length > 0, `trial=${trial}: Gemini truncated functionCall must carry thoughtSignature`);
                        geminiSignedFcHits++;
                    }
                }
            }
        }
        if (isClaude) claudeChecked++;
        else geminiChecked++;
    }

    assert.equal(geminiChecked, 40);
    assert.equal(claudeChecked, 40);
    assert.ok(geminiFitsHits >= 20, `expected >=20 fitting Gemini trials, got ${geminiFitsHits}`);
    assert.ok(claudeFitsHits >= 20, `expected >=20 fitting Claude trials, got ${claudeFitsHits}`);
    assert.ok(truncatedHits >= 40, `expected >=40 real truncations, got ${truncatedHits}`);
    assert.ok(geminiSignedFcHits >= 10, `expected >=10 signed Gemini truncated functionCall checks, got ${geminiSignedFcHits}`);
});

test("PBT: a fitting last user turn keeps all its parts when the preceding model turn is oversized", () => {
    const rng = makePrng(0x711b0003);
    const anchor = { role: "user", parts: [{ text: "Initial request" }] };
    const signed = { thought: true, text: "keep intact", thoughtSignature: "original" };
    const image = { inlineData: { mimeType: "image/png", data: "AA==" } };
    for (const model of ["gemini-4-argon", "claude-opus-4-6-thinking"]) {
        for (let trial = 0; trial < 12; trial++) {
            const budget = 400 + Math.floor(rng() * 800);
            // Alternate between a reply that fits alone and one that exceeds the entire budget.
            const bridge = { role: "model", parts: [signed, { text: "x".repeat(budget * (trial % 2 ? 3 : 4)) + "model end" }] };
            const latestSize = budget + Math.floor(rng() * budget * 2);
            const latest = { role: "user", parts: [{ text: "Revised request " + "y".repeat(latestSize) }, image] };
            const contents = [anchor, bridge, latest];
            const original = structuredClone(contents);
            const result = truncateV1ContentsForBudget(contents, budget, { model });
            assert.ok(result.truncated && result.fits);
            assert.deepEqual(result.contents.map(c => c.role), ["user", "model", "user"]);
            assert.deepEqual(result.contents[0], original[0]);
            assert.deepEqual(result.contents[2], original[2]);
            const parts = result.contents[1]!.parts as Array<{ text: string }>;
            assert.deepEqual(parts[0], signed);
            assert.ok(parts[1]!.text.endsWith("model end"));
            assert.deepEqual(contents, original);
            assert.equal(truncateV1ContentsForBudget(result.contents, budget, { model }).truncated, false);
        }
    }
});

test("checkpoint tail recovery never uses an unpaired call or a signed text fragment as a bridge", () => {
    const anchor = { role: "user", parts: [{ text: "Initial request" }] };
    const text = "x".repeat(4000);
    const latest = { role: "user", parts: [{ text: "Next request" }] };
    const call = { functionCall: { id: "one", name: "read_file", args: {} }, thoughtSignature: "sig" };
    const response = { functionResponse: { id: "one", name: "read_file", response: { output: "ok" } } };
    for (const [bridge, last] of [
        [{ role: "model", parts: [{ text, thought_signature: "signed" }] }, latest],
        [{ role: "model", parts: [{ text }, call] }, latest],
        [{ role: "model", parts: [call] }, { role: "user", parts: [response, { text }] }],
    ]) {
        const result = truncateV1ContentsForBudget([anchor, bridge, last], 300, { model: "gemini-4-argon" });
        assert.deepEqual(result.contents, [anchor]);
    }
});

test("CHECKPOINT fallback never restores an orphaned mixed response after dropping its call", () => {
    const anchor = { role: "user", parts: [{ text: "initial" }] };
    const call = { role: "model", parts: [{ functionCall: { id: "c", name: "read", args: { data: "x".repeat(8000) } } }] };
    const parts = [{ functionResponse: { id: "c", name: "read", response: { output: "ok" } } }, { text: "y".repeat(4000) }];
    for (const prefix of [[], [anchor]]) {
        const result = truncateV1ContentsForBudget([...prefix, call, { role: "function", parts }], 300);
        assert.deepEqual(result.contents, prefix);
        assert.equal(result.fits, prefix.length > 0);
    }
});

test("PBT: spliceV1ContinuationInner keeps single continuation token and strips stale tokens across locations", () => {
    const rng = makePrng(0x711c0003);
    const locs = ["meta", "inner", "generationConfig"] as const;
    const keys = ["continuationToken", "continuation_token"] as const;
    let splicedCount = 0;

    for (let trial = 0; trial < 90; trial++) {
        const staleLoc = locs[Math.floor(rng() * locs.length)]!;
        const staleKey = keys[Math.floor(rng() * keys.length)]!;
        const freshLoc = locs[Math.floor(rng() * locs.length)]!;
        const freshKey = keys[Math.floor(rng() * keys.length)]!;

        const cachedInner: Record<string, unknown> = {
            contents: [{ role: "user", parts: [{ text: `cached_${trial}` }] }],
            generationConfig: { temperature: 0.2, maxOutputTokens: 1000 },
        };
        if (staleLoc === "inner") cachedInner[staleKey] = `stale_${trial}`;
        if (staleLoc === "generationConfig") (cachedInner.generationConfig as Record<string, unknown>)[staleKey] = `stale_${trial}`;

        const incomingMeta: Record<string, unknown> = { model: "gemini-4-argon" };
        const incomingInner: Record<string, unknown> = {
            contents: [{ role: "user", parts: [{ text: "client tampered contents must be ignored" }] }],
            generationConfig: { maxOutputTokens: 4096 + trial },
        };
        if (freshLoc === "meta") incomingMeta[freshKey] = `fresh_${trial}`;
        else if (freshLoc === "inner") incomingInner[freshKey] = `fresh_${trial}`;
        else (incomingInner.generationConfig as Record<string, unknown>)[freshKey] = `fresh_${trial}`;

        const cont = findV1Continuation(incomingMeta, incomingInner);
        assert.ok(cont);
        const spliced = spliceV1ContinuationInner(cachedInner, incomingInner, cont);
        assert.deepEqual(spliced.contents, cachedInner.contents, `trial=${trial}: cached contents must stay byte-identical`);
        const splicedGen = spliced.generationConfig as Record<string, unknown>;
        assert.equal(splicedGen.maxOutputTokens, 4096 + trial);

        // Count ALL continuation token keys across root + generationConfig
        const found: string[] = [];
        for (const k of keys) {
            if (k in spliced) found.push(`inner.${k}:${String(spliced[k])}`);
            if (k in splicedGen) found.push(`gc.${k}:${String(splicedGen[k])}`);
        }
        if (freshLoc === "meta") {
            assert.equal(found.length, 0, `trial=${trial}: meta-carried continuation must leave 0 tokens inside inner`);
        } else {
            assert.equal(found.length, 1, `trial=${trial}: must have exactly 1 token in inner, got ${JSON.stringify(found)}`);
            assert.ok(found[0]!.endsWith(`fresh_${trial}`));
        }

        const stripped = stripV1ContinuationTokens(spliced, incomingMeta);
        assert.equal(findV1Continuation(stripped.meta, stripped.inner), undefined, `trial=${trial}: strip must clear all locations`);
        splicedCount++;
    }

    assert.equal(splicedCount, 90);
});
