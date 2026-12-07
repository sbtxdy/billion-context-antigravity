import test from "node:test";
import assert from "node:assert/strict";
import type { BiliMessage } from "acp-kernel/wire";
import { applyLiveZoneIngestClean } from "../src/ingest-clean.ts";

function makePrng(seedInit: number): () => number {
    let seed = seedInit >>> 0;
    return () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

test("PBT: ingest-clean deterministic >4KB recipe replay, same-turn idempotency, Google nested response, and decompress zero-leak", () => {
    const rng = makePrng(0x149e5701);
    let plainHits = 0;
    let googleHits = 0;
    let replayExactHits = 0;
    let decompressZeroLeakHits = 0;
    let alreadySentPreserved = 0;

    for (let trial = 0; trial < 60; trial++) {
        const isGoogle = trial % 2 === 1;
        const jwtNeedle = ["eyJhbGciOiJIUzI1NiJ9", `eyJ0cmlhbCI6${trial}fQ`, "FakeSigToken987654321"].join(".");
        const pgNeedle = `Secr3tPass${trial}`;
        const repeatLine = `INFO worker tick step=${trial} ok`;
        const noiseBlock = Array.from({ length: 14 }, () => repeatLine).join("\n") + "\n\n\n\n\n";
        const bigBody = [
            noiseBlock.repeat(8),
            `token=Bearer ${jwtNeedle}`,
            `url=postgres://app:${pgNeedle}@db.local:5432/prod`,
            "A".repeat(4200),
            noiseBlock.repeat(4),
        ].join("\n");

        const msgId = `tool_res_${trial}`;
        const sentRawId = `sent_raw_${trial}`;
        const msg: BiliMessage = isGoogle
            ? {
                id: msgId,
                role: "tool",
                contentType: "tool-result",
                toolName: "bash",
                toolCallId: `c_${trial}`,
                text: JSON.stringify({ output: bigBody }),
                rawGoogleParts: [
                    {
                        functionResponse: {
                            name: "bash",
                            response: { output: bigBody },
                        },
                    },
                ],
            }
            : {
                id: msgId,
                role: "tool",
                contentType: "tool-result",
                toolName: "bash",
                toolCallId: `c_${trial}`,
                text: bigBody,
            };

        const rawSentMsg: BiliMessage = {
            id: sentRawId,
            role: "tool",
            contentType: "tool-result",
            toolName: "bash",
            toolCallId: `c_raw_${trial}`,
            text: noiseBlock.repeat(5) + "plain raw sent output",
        };

        const cfg = {
            enabled: true,
            redactSecrets: true,
            minChars: 1200,
            minSavedChars: 64,
            minSavedRatio: 0.02,
            maxConsecutiveBlankLines: 1,
            repeatLineThreshold: 3,
        };

        // Turn 1: initial clean + secret redaction (>4KB triggers compact re-clean recipe)
        const r1 = applyLiveZoneIngestClean([msg, rawSentMsg], {
            config: cfg,
            alreadySentIds: new Set([sentRawId]),
        });
        assert.ok(r1.cleanedCount >= 1, `trial=${trial}: expected msg to be cleaned`);
        assert.ok((r1.redactedCount ?? 0) >= 1, `trial=${trial}: expected secrets to be redacted`);
        assert.equal(r1.messages[1]!.text, rawSentMsg.text, `trial=${trial}: alreadySent raw message must not change`);
        alreadySentPreserved++;

        const firstSerialized = JSON.stringify(r1.messages[0]!);
        assert.equal(firstSerialized.includes(jwtNeedle), false, `trial=${trial}: JWT needle leaked`);
        assert.equal(firstSerialized.includes(pgNeedle), false, `trial=${trial}: PG password leaked`);
        if (isGoogle) {
            const parts = r1.messages[0]!.rawGoogleParts as Array<{ functionResponse?: { response?: { output?: string } } }>;
            const outText = String(parts[0]?.functionResponse?.response?.output ?? "");
            assert.equal(outText.includes(jwtNeedle), false);
            assert.equal(outText.includes(pgNeedle), false);
            googleHits++;
        } else {
            plainHits++;
        }

        // Turn 2: flip noise-cleaning thresholds drastically; replay MUST stay byte-identical
        const r2 = applyLiveZoneIngestClean([msg, rawSentMsg], {
            config: {
                enabled: true,
                redactSecrets: rng() < 0.5,
                minChars: 99_999,
                minSavedChars: 50_000,
                minSavedRatio: 0.9,
            },
            ledger: r1.ledger,
        });
        assert.equal(r2.replayedCount, 1, `trial=${trial}: expected deterministic replay`);
        assert.equal(JSON.stringify(r2.messages[0]!), firstSerialized, `trial=${trial}: replay bytes drifted across config change`);
        replayExactHits++;

        // Same-turn idempotency on already-cleaned message
        const r2Idem = applyLiveZoneIngestClean([r1.messages[0]!, rawSentMsg], {
            config: cfg,
            ledger: r1.ledger,
        });
        assert.equal(JSON.stringify(r2Idem.messages[0]!), firstSerialized, `trial=${trial}: cleaned output must be idempotent`);

        // Turn 3: fold msgId (prunes cleanedById but remembers redactedIds), then decompress msg back to live zone
        const rFolded = applyLiveZoneIngestClean([{ ...msg, text: "[ACP stored]" }], {
            config: cfg,
            ledger: r1.ledger,
            coveredIds: new Set([msgId]),
        });
        assert.equal(rFolded.ledger.cleanedById[msgId], undefined, `trial=${trial}: covered message recipe pruned`);
        assert.ok(rFolded.ledger.redactedIds?.includes(msgId), `trial=${trial}: redactedIds must survive pruning`);

        const rDecompressed = applyLiveZoneIngestClean([msg], {
            config: { ...cfg, redactSecrets: true },
            ledger: rFolded.ledger,
        });
        const decompSerialized = JSON.stringify(rDecompressed.messages[0]!);
        assert.equal(decompSerialized.includes(jwtNeedle), false, `trial=${trial}: decompressed JWT leaked`);
        assert.equal(decompSerialized.includes(pgNeedle), false, `trial=${trial}: decompressed PG password leaked`);
        decompressZeroLeakHits++;
    }

    assert.equal(plainHits, 30);
    assert.equal(googleHits, 30);
    assert.equal(replayExactHits, 60);
    assert.equal(decompressZeroLeakHits, 60);
    assert.equal(alreadySentPreserved, 60);
});
