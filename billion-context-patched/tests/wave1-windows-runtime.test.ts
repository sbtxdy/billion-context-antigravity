import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _resetUpstreamProxyForTest, resolveProxyDecision } from "../src/upstream-proxy.ts";
import { closeLogger, configureLogger, log } from "../src/logger.ts";
import { configureLogRetention, defaultLogRetentionPolicy, logGenerations } from "../src/log-retention.ts";
import { rmrf } from "./tmp-rm.ts";

const TARGET = "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent";

test("resolveProxyDecision(defaultDirect): never blocks synchronously on reg query and preserves env/explicit systemProxy diagnostics", () => {
    _resetUpstreamProxyForTest();
    try {
        // 1. Default-direct without injected systemProxy must return immediately
        //    using in-memory cache/sentinel (background refresh is async).
        const t0 = performance.now();
        for (let i = 0; i < 20; i++) {
            const d = resolveProxyDecision({}, "", TARGET, {
                biliPort: 8787,
                explicitDirect: true,
                defaultDirect: true,
            });
            assert.equal(d.source, "direct");
            assert.equal(d.proxy, undefined);
        }
        const elapsedMs = performance.now() - t0;
        assert.ok(elapsedMs < 250, `defaultDirect hot path should not synchronously spawn reg.exe (took ${elapsedMs.toFixed(1)}ms)`);

        // 2. Environment proxy diagnostic stays intact in defaultDirect mode
        const envDiag = resolveProxyDecision({}, "", TARGET, {
            biliPort: 8787,
            explicitDirect: true,
            defaultDirect: true,
            httpsProxy: "http://127.0.0.1:7890",
        });
        assert.equal(envDiag.source, "direct");
        assert.equal(envDiag.proxy, undefined);
        assert.deepEqual(envDiag.skippedProxy, {
            proxy: "http://127.0.0.1:7890/",
            source: "HTTPS_PROXY",
        });

        // 3. Explicit injected systemProxy keeps exact windows-system + bypass diagnostics
        const sysDiag = resolveProxyDecision({}, "", TARGET, {
            biliPort: 8787,
            explicitDirect: true,
            defaultDirect: true,
            systemProxy: {
                enabled: true,
                https: "http://127.0.0.1:7897",
                bypass: "localhost;127.*;<local>",
            },
        });
        assert.equal(sysDiag.source, "direct");
        assert.deepEqual(sysDiag.skippedProxy, {
            proxy: "http://127.0.0.1:7897/",
            source: "windows-system",
        });

        const bypassed = resolveProxyDecision({}, "", "https://127.0.0.1:8443/v1/messages", {
            biliPort: 8787,
            explicitDirect: true,
            defaultDirect: true,
            systemProxy: {
                enabled: true,
                https: "http://127.0.0.1:7897",
                bypass: "localhost;127.*;<local>",
            },
        });
        assert.equal(bypassed.source, "direct");
        assert.equal(bypassed.skippedProxy, undefined);
    } finally {
        _resetUpstreamProxyForTest();
    }
});

test("logger: throttles activeFileSize stat probes within 50-line/2s window on steady files and detects external rename at threshold", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-logger-throttle-"));
    const file = path.join(dir, "bili.log");
    configureLogRetention({ segmentBytes: 10 * 1024 * 1024, budgetBytes: 64 * 1024 * 1024 });
    try {
        // Seed file >= 16 KiB so logger enters steady-state 2000ms / 50-line stat throttle
        fs.writeFileSync(file, "seed-".repeat(4_096) + "\n");
        configureLogger(file);
        log("info", "warmup-line");

        const moved = path.join(dir, "renamed-away.log");
        fs.renameSync(file, moved);

        // Within the 50-line burst (< 2000ms), activeFileSize stays throttled (no per-line fstat/stat)
        for (let i = 0; i < 10; i++) {
            log("info", `throttled-burst-${i}`);
        }
        assert.equal(fs.existsSync(file), false, "throttled burst must not stat-probe every single line");

        // Crossing the 50-line threshold triggers a probe, detects the rename, and recreates bili.log
        for (let i = 0; i < 45; i++) {
            log("info", `threshold-burst-${i}`);
        }
        await closeLogger();

        assert.equal(fs.existsSync(file), true, "reaches 50-line threshold and recreates active bili.log");
        const recreated = fs.readFileSync(file, "utf8");
        assert.match(recreated, /threshold-burst-44/, "post-reopen lines land in the recreated active file");
    } finally {
        await closeLogger();
        configureLogRetention(defaultLogRetentionPolicy());
        rmrf(dir);
    }
});

test("logger: retires stream before sealing and preserves all lines across rapid rotations", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-logger-retire-"));
    const file = path.join(dir, "bili.log");
    configureLogRetention({ segmentBytes: 128, budgetBytes: 1024 * 1024 });
    try {
        configureLogger(file);
        for (let i = 0; i < 20; i++) {
            log("info", `wave1-rot-${i}-${"z".repeat(48)}`);
        }
        await closeLogger();

        const gens = logGenerations(file);
        assert.ok(gens.length >= 3, `expected multiple sealed generations + active, got ${gens.length}`);
        assert.equal(gens.at(-1)?.active, true, "active generation must be last");
        const combined = gens.map((g) => fs.readFileSync(g.path, "utf8")).join("");
        const ids = [...combined.matchAll(/wave1-rot-(\d+)-z+/g)].map((m) => Number(m[1]));
        assert.deepEqual(ids, Array.from({ length: 20 }, (_, i) => i));
    } finally {
        await closeLogger();
        configureLogRetention(defaultLogRetentionPolicy());
        rmrf(dir);
    }
});
