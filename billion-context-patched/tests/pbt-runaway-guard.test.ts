import test from "node:test";
import assert from "node:assert/strict";
import {
    ACP_TAG_THRESHOLD,
    TEXT_RUN_THRESHOLD,
    TOOL_XML_THRESHOLD,
    createRunawayGuard,
    wrapStreamWithRunawayGuard,
    type RunawayVerdict,
} from "../src/runaway-guard.ts";

function makePrng(seedInit: number): () => number {
    let seed = seedInit >>> 0;
    return () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function chunkStreamRandomly(bytes: Buffer, rng: () => number): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            let off = 0;
            while (off < bytes.length) {
                const step = 1 + Math.floor(rng() * 17);
                controller.enqueue(bytes.subarray(off, Math.min(bytes.length, off + step)));
                off += step;
            }
            controller.close();
        },
    });
}

async function collectBytes(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
    const reader = stream.getReader();
    const parts: Buffer[] = [];
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts);
}

test("PBT: wrapStreamWithRunawayGuard preserves clean & tool-argument SSE bytes identically across arbitrary splits", async () => {
    const rng = makePrng(0x90aa0001);
    let cleanTrials = 0;
    let excludedArgTrials = 0;

    for (let trial = 0; trial < 80; trial++) {
        const lines: string[] = [];
        const events = 3 + Math.floor(rng() * 6);
        let usedExcluded = false;
        for (let i = 0; i < events; i++) {
            if (i % 3 === 0) {
                // Excluded branches (arguments / partial_json / args) may hold giant repeated chars without tripping text-run
                const longRepeated = "Q".repeat(TEXT_RUN_THRESHOLD + 50);
                lines.push(`data: ${JSON.stringify({ type: "response.output_item.added", item: { type: "function_call", arguments: longRepeated } })}\n\n`);
                usedExcluded = true;
            } else {
                const text = `clean_delta_${trial}_${i}_😀_ok`;
                lines.push(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
            }
        }
        lines.push("data: [DONE]\n\n");
        const raw = Buffer.from(lines.join(""), "utf8");
        let tripped: RunawayVerdict | null = null;
        const wrapped = wrapStreamWithRunawayGuard(chunkStreamRandomly(raw, rng), (v) => { tripped = v; });
        const out = await collectBytes(wrapped);
        assert.equal(tripped, null, `trial=${trial}: clean/tool-arg stream must never trip`);
        assert.equal(out.equals(raw), true, `trial=${trial}: output bytes drifted under random chunk splits`);
        cleanTrials++;
        if (usedExcluded) excludedArgTrials++;
    }

    assert.equal(cleanTrials, 80);
    assert.ok(excludedArgTrials >= 60, `expected >=60 tool-argument immunity trials, got ${excludedArgTrials}`);
});

test("PBT: runaway lanes trip reliably on acp-enumeration, tool-xml-flood, and text-run across arbitrary chunking", async () => {
    const rng = makePrng(0x90aa0002);
    let acpTrips = 0;
    let xmlTrips = 0;
    let textTrips = 0;

    for (let trial = 0; trial < 30; trial++) {
        // 1. acp-enumeration lane
        const acpParts: string[] = [];
        for (let i = 1; i <= ACP_TAG_THRESHOLD + 5; i++) {
            const ref = `m${String(i).padStart(5, "0")}`;
            acpParts.push(`<acp tokens="0" type="text">${ref}</acp>`);
        }
        const gAcp = createRunawayGuard();
        let vAcp: RunawayVerdict = { tripped: false };
        const acpStr = acpParts.join("");
        for (let off = 0; off < acpStr.length;) {
            const step = 1 + Math.floor(rng() * 19);
            vAcp = gAcp.feed(acpStr.slice(off, off + step));
            off += step;
            if (vAcp.tripped) break;
        }
        assert.equal(vAcp.tripped, true, `trial=${trial}: acp-enumeration must trip`);
        assert.equal(vAcp.reason, "acp-enumeration");
        acpTrips++;

        // 2. tool-xml-flood lane
        const xmlPayload = "<tool_call><invoke name=\"read_file\"/></tool_call>".repeat(TOOL_XML_THRESHOLD + 10);
        const gXml = createRunawayGuard();
        let vXml: RunawayVerdict = { tripped: false };
        for (let off = 0; off < xmlPayload.length;) {
            const step = 1 + Math.floor(rng() * 23);
            vXml = gXml.feed(xmlPayload.slice(off, off + step));
            off += step;
            if (vXml.tripped) break;
        }
        assert.equal(vXml.tripped, true, `trial=${trial}: tool-xml-flood must trip`);
        assert.equal(vXml.reason, "tool-xml-flood");
        xmlTrips++;

        // 3. text-run lane via SSE stream
        const rep = "A".repeat(TEXT_RUN_THRESHOLD + 64);
        const sseRaw = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: rep } }] })}\n\n`, "utf8");
        let streamVerdict: RunawayVerdict | null = null;
        const wrapped = wrapStreamWithRunawayGuard(chunkStreamRandomly(sseRaw, rng), (v) => { streamVerdict = v; });
        await collectBytes(wrapped);
        assert.ok(streamVerdict !== null && (streamVerdict as RunawayVerdict).tripped, `trial=${trial}: text-run stream must trip`);
        assert.equal((streamVerdict as RunawayVerdict).reason, "text-run");
        textTrips++;
    }

    assert.equal(acpTrips, 30);
    assert.equal(xmlTrips, 30);
    assert.equal(textTrips, 30);
});
