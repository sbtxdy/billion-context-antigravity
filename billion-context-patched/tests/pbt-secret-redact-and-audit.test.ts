import test from "node:test";
import { redactSecretsInText as maskLog, redactForPublish } from "../src/log-mask.ts";
import assert from "node:assert/strict";
import { redactSecretsInText } from "../src/secret-redact.ts";
import { groundRelativeDates } from "../src/compress-audit.ts";

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function randToken(rng: () => number, len: number): string {
    let s = "";
    for (let i = 0; i < len; i++) s += ALNUM[Math.floor(rng() * ALNUM.length)]!;
    return s;
}

test("PBT: redactSecretsInText is strictly idempotent over arbitrary secret/normal URL/code combinations", () => {
    const SEED = 0x91c28e73;
    const rng = mulberry32(SEED);

    for (let i = 0; i < 150; i++) {
        // Construct test credentials synthetically (never literal valid tokens in repo)
        const anthropicKey = ["sk", "ant", "api03", randToken(rng, 24)].join("-");
        const openaiKey = ["sk", "proj", randToken(rng, 26)].join("-");
        const googleKey = "AIza" + "Sy" + randToken(rng, 33);
        const ghToken = ["ghp", randToken(rng, 36)].join("_");
        const jwt = [
            "eyJhbGciOiJIUzI1NiJ9",
            "eyJzdWIiOiJ" + randToken(rng, 10) + "In0",
            randToken(rng, 24),
        ].join(".");
        const dbUrlPass = randToken(rng, 6) + "p@ss" + randToken(rng, 4);
        const dbUrl = `postgres://user1:${dbUrlPass}@db.internal:5432/prod`;
        const normalEmailUrl = `https://docs.example.com/users/alice@example.com/profile?tab=1`;
        const pemBlock = `${"-----BEGIN"} RSA PRIVATE KEY-----\n${randToken(rng, 64)}\n${"-----END"} RSA PRIVATE KEY-----`;

        const lines = [
            `A=${anthropicKey}`,
            `B=${openaiKey}`,
            `C=${googleKey}`,
            `D=${ghToken}`,
            `Authorization: Bearer ${jwt}`,
            `URL=${dbUrl}`,
            `SAFE=${normalEmailUrl}`,
            pemBlock,
            `KEEP=[REDACTED:custom_marker]`,
        ];
        // Deterministic Fisher-Yates shuffle
        for (let j = lines.length - 1; j > 0; j--) {
            const k = Math.floor(rng() * (j + 1));
            [lines[j], lines[k]] = [lines[k]!, lines[j]!];
        }
        const raw = lines.join("\n");

        const vendorTokens = ["github_pat_", "glpat-", "xoxb-", "rk_live_"].map(prefix => prefix + randToken(rng, 64));
        vendorTokens.push("AKIA" + "A1".repeat(8), "ASIA" + "B2".repeat(8));
        for (const mask of [maskLog, redactForPublish]) {
            const safe = mask([raw, ...vendorTokens].join("\n"));
            for (const secret of [ghToken, pemBlock.split("\n")[1]!, ...vendorTokens]) assert.ok(!safe.includes(secret));
            assert.equal(mask(safe), safe);
        }
        const r1 = redactSecretsInText(raw);
        assert.equal(r1.changed, true, `seed=${SEED} iter=${i}: expected secrets redacted`);
        assert.ok(!r1.text.includes(anthropicKey));
        assert.ok(!r1.text.includes(openaiKey));
        assert.ok(!r1.text.includes(googleKey));
        assert.ok(!r1.text.includes(ghToken));
        assert.ok(!r1.text.includes(jwt));
        assert.ok(!r1.text.includes(dbUrlPass));
        assert.ok(r1.text.includes("alice@example.com"), `seed=${SEED} iter=${i}: normal non-credential URL must survive`);
        assert.ok(r1.text.includes("[REDACTED:custom_marker]"));

        // Strict idempotency
        const r2 = redactSecretsInText(r1.text);
        assert.equal(r2.changed, false, `seed=${SEED} iter=${i}: second pass changed=${r2.changed}`);
        assert.equal(r2.redactedCount, 0);
        assert.equal(r2.text, r1.text);
    }
});

test("PBT: groundRelativeDates handles cross-leap-year / cross-year boundaries, is idempotent, and leaves code/compounds intact", () => {
    const SEED = 0x24d1a801;
    const rng = mulberry32(SEED);
    const dates = [
        "2024-03-01", // leap year day after Feb 29
        "2025-03-01", // non-leap year day after Feb 28
        "2026-01-01", // New Year's Day
        "2026-12-31", // New Year's Eve
        "2028-02-29", // leap day itself
    ];
    const expectedYesterday: Record<string, string> = {
        "2024-03-01": "2024-02-29",
        "2025-03-01": "2025-02-28",
        "2026-01-01": "2025-12-31",
        "2026-12-31": "2026-12-30",
        "2028-02-29": "2028-02-28",
    };

    for (let i = 0; i < 100; i++) {
        const refDate = dates[Math.floor(rng() * dates.length)]!;
        const refMs = Date.UTC(
            Number(refDate.slice(0, 4)),
            Number(refDate.slice(5, 7)) - 1,
            Number(refDate.slice(8, 10)),
            12, 0, 0,
        );
        const text = [
            `昨天修了 #${i} 的缓存 bug，today 继续压测。`,
            `\`昨天\` 和 \`\`\`ts\nconst d = "yesterday";\n\`\`\``,
            `前天日志异常，今天完成验证。`,
        ].join("\n");

        const g1 = groundRelativeDates(text, refMs);
        assert.equal(g1.changed, true, `seed=${SEED} iter=${i}`);
        assert.ok(g1.text.includes(`昨天 (${expectedYesterday[refDate]})`), `seed=${SEED} iter=${i}: ${refDate} -> ${g1.text}`);
        assert.ok(g1.text.includes(`today (${refDate})`), `seed=${SEED} iter=${i}`);
        assert.ok(g1.text.includes("`昨天`"), "inline code must remain untouched");
        assert.ok(g1.text.includes(`const d = "yesterday";`), "fenced code must remain untouched");

        // Idempotent second pass
        const g2 = groundRelativeDates(g1.text, refMs);
        assert.equal(g2.changed, false, `seed=${SEED} iter=${i}: second pass must be a no-op`);
        assert.equal(g2.groundedCount, 0);
        assert.equal(g2.text, g1.text);
    }
});
