import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    configureLogger,
    log,
    closeLogger,
    setLogCapture,
} from "../src/logger.ts";
import { configureLogRetention, defaultLogRetentionPolicy, logGenerations } from "../src/log-retention.ts";
import { logRetentionStatus } from "../src/logger.ts";
import { rmrf } from "./tmp-rm.ts";

/** Poll until the file exists with a stable non-zero size (open completed,
 *  line flushed). #1208: a missing file reads like the initial sentinel, so
 *  without the size>0 gate this returned after ~60ms while the stream open was
 *  still in flight — the clobber/reopen assertions below then raced it. */
async function settle(file: string, timeoutMs = 3000): Promise<void> {
    const start = Date.now();
    let last = -1;
    let stable = 0;
    while (Date.now() - start < timeoutMs) {
        const size = fs.existsSync(file) ? fs.statSync(file).size : -1;
        if (size > 0 && size === last) {
            stable++;
            if (stable >= 3) return;
        } else {
            stable = 0;
            last = size;
        }
        await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`settle timed out: ${file} never reached a stable non-zero size within ${timeoutMs}ms`);
}

test("external rename: subsequent lines land in the new file, the renamed-away file stays frozen", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-logger-"));
    const file = path.join(dir, "bili.log");
    configureLogger(file);
    try {
        log("info", "before-1");
        log("info", "before-2");
        await settle(file);

        // Operator-side rename (logrotate, a manual copy-out). The name is
        // arbitrary; what matters is that the held fd is detected as orphaned.
        const moved = path.join(dir, "operator-rotated.log");
        fs.renameSync(file, moved);
        const movedSize = fs.statSync(moved).size;
        assert.ok(movedSize > 0, "pre-rename lines must be flushed to the renamed-away file");

        log("info", "after-1");
        log("info", "after-2");
        await settle(file);

        assert.ok(fs.existsSync(file), "new bili.log must be recreated");
        const content = fs.readFileSync(file, "utf8");
        assert.ok(content.includes("after-1"), "new file must receive post-rename lines");
        assert.ok(content.includes("after-2"));
        assert.ok(!content.includes("before-1"), "pre-rename lines must not leak into the new file");
        assert.equal(fs.statSync(moved).size, movedSize, "the renamed-away file must not grow");
    } finally {
        await closeLogger();
        rmrf(dir);
    }
});

test("reopen failure: degrades to stderr-only with one [warn], no crash", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-logger-"));
    const file = path.join(dir, "sub", "bili.log");
    fs.mkdirSync(path.join(dir, "sub"));
    configureLogger(file);
    const warns: string[] = [];
    setLogCapture((level, msg) => {
        if (level === "warn") warns.push(msg);
    });
    try {
        log("info", "works-before");
        await settle(file);

        // Clobber the path: remove the dir, then put a regular file where the
        // dir was, so mkdirSync(dirname) throws ENOTDIR on every reopen.
        rmrf(dir);
        fs.writeFileSync(dir, "blocker");

        log("info", "after-clobber"); // must not throw
        log("info", "still-alive"); // must not throw, must not re-warn

        assert.equal(warns.length, 1, "exactly one [warn] per degradation episode");
        assert.match(warns[0], /bili\.log/);
        assert.match(warns[0], /stderr-only/);
        assert.ok(!fs.existsSync(file), "degraded logging must not resurrect the file");
    } finally {
        setLogCapture(null);
        await closeLogger();
        rmrf(dir);
    }
});

test("direct forensic appends are sealed before the next logger line", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-direct-append-"));
    const file = path.join(dir, "bili.log");
    configureLogRetention({ segmentBytes: 1 });
    configureLogger(file);
    try {
        log("info", "before-external-append");
        await settle(file);
        fs.appendFileSync(file, "external forensic line\n");
        log("info", "after-external-append");
        await settle(file);
        const sealed = logGenerations(file).filter((g) => !g.active).map((g) => fs.readFileSync(g.path, "utf8")).join("");
        assert.match(sealed, /before-external-append/);
        assert.match(sealed, /external forensic line/);
        assert.match(fs.readFileSync(file, "utf8"), /after-external-append/);
    } finally {
        await closeLogger();
        configureLogRetention(defaultLogRetentionPolicy());
        rmrf(dir);
    }
});

test("retention status reports current active bytes, not an open-time snapshot", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-active-budget-"));
    const file = path.join(dir, "bili.log");
    configureLogRetention({ budgetBytes: 1 });
    configureLogger(file);
    try {
        log("info", "active file grew past its one-byte budget after opening");
        await settle(file);
        const coverage = logRetentionStatus();
        assert.equal(coverage?.activeBytes, fs.statSync(file).size);
        assert.match(coverage?.message ?? "", /active log alone/);
    } finally {
        await closeLogger();
        configureLogRetention(defaultLogRetentionPolicy());
        rmrf(dir);
    }
});

test("budget reclamation waits for the rotated stream to drain", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-drain-retention-"));
    const file = path.join(dir, "bili.log");
    const generation = path.join(dir, "bili.log.archive", "20200101T000000000-1-1", "bili.log");
    fs.mkdirSync(path.dirname(generation), { recursive: true });
    fs.writeFileSync(generation, "x".repeat(2 * 1024 * 1024));
    configureLogger(file);
    configureLogRetention({ segmentBytes: 10 * 1024 * 1024, budgetBytes: 1024 * 1024 });
    const originalEnd = fs.WriteStream.prototype.end;
    let releaseDrain: (() => void) | undefined;
    try {
        log("info", "before-rotation");
        fs.WriteStream.prototype.end = function (this: fs.WriteStream, callback?: () => void) {
            releaseDrain = callback;
            return Reflect.apply(originalEnd, this, []);
        } as typeof originalEnd;
        configureLogRetention({ segmentBytes: 1, budgetBytes: 1024 * 1024 });
        log("info", "new-active");
        assert.ok(fs.existsSync(generation), "reclamation must wait for end() completion");
        assert.ok(releaseDrain, "the replacement path must subscribe to stream completion");
        releaseDrain();
        assert.ok(!fs.existsSync(generation), "the last completed drain releases the pending budget pass");
    } finally {
        fs.WriteStream.prototype.end = originalEnd;
        await closeLogger();
        configureLogRetention(defaultLogRetentionPolicy());
        rmrf(dir);
    }
});

test("reclamation still runs when a replaced stream closes without finishing", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-drain-close-retention-"));
    const file = path.join(dir, "bili.log");
    const generation = path.join(dir, "bili.log.archive", "20200101T000000000-1-1", "bili.log");
    fs.mkdirSync(path.dirname(generation), { recursive: true });
    fs.writeFileSync(generation, "x".repeat(2 * 1024 * 1024));
    configureLogger(file);
    configureLogRetention({ segmentBytes: 10 * 1024 * 1024, budgetBytes: 1024 * 1024 });
    const originalEnd = fs.WriteStream.prototype.end;
    let held: fs.WriteStream | undefined;
    try {
        log("info", "seed");
        fs.WriteStream.prototype.end = function (this: fs.WriteStream) {
            held = this;
        } as typeof originalEnd;
        configureLogRetention({ segmentBytes: 1, budgetBytes: 1024 * 1024 });
        log("info", "trigger-rotation");
        assert.ok(fs.existsSync(generation), "gate stays closed while a drain is pending");
        assert.ok(held, "captured the replaced stream");
        held!.emit("close");
        assert.ok(!fs.existsSync(generation), "'close' releases the retention gate even without 'finish'");
    } finally {
        fs.WriteStream.prototype.end = originalEnd;
        await closeLogger();
        configureLogRetention(defaultLogRetentionPolicy());
        rmrf(dir);
    }
});

test("internal 10MB rotation: post-rotation line lands in the fresh file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-logger-"));
    const file = path.join(dir, "bili.log");
    const stderrSink = fs.createWriteStream(path.join(dir, "stderr.txt"));
    const origStderr = process.stderr;
    Object.defineProperty(process, "stderr", { value: stderrSink, configurable: true });
    configureLogger(file);
    try {
        log("info", "x".repeat(11 * 1024 * 1024));
        await settle(file);
        log("info", "post-rotation");
        await settle(file);

        const content = fs.readFileSync(file, "utf8");
        assert.ok(content.includes("post-rotation"), "post-rotation line must land in the fresh file");
        assert.ok(!content.includes("xxx"), "oversized line must have rotated out");
        const gens = logGenerations(file).filter((g) => !g.active);
        assert.equal(gens.length, 1, "the oversized file was sealed into exactly one generation");
        assert.ok(gens[0]!.sizeBytes >= 11 * 1024 * 1024, "the sealed generation holds the rotated oversized file");
    } finally {
        await closeLogger();
        Object.defineProperty(process, "stderr", { value: origStderr, configurable: true });
        await new Promise<void>((resolve) => {
            try {
                stderrSink.end(() => resolve());
            } catch {
                resolve();
            }
        });
        rmrf(dir);
    }
});

test("AC-R2-7: failed sealActiveLog applies exponential backoff, skips syscall storm during cooldown, and resets after recovery", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-logger-backoff-"));
    const file = path.join(dir, "bili.log");
    const archivePath = `${file}.archive`;
    const origDateNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    configureLogRetention({ segmentBytes: 256, budgetBytes: 1024 * 1024 });
    configureLogger(file);
    try {
        // Seed active file past segmentBytes while blocking archive directory creation
        // with a regular file so sealActiveLog() deterministically returns { sealed: null }.
        fs.writeFileSync(archivePath, "lock-blocker");
        log("info", "seed-" + "a".repeat(300));

        // Failure #1 at t=0 -> enters 5s backoff window
        log("info", "rot-fail-1");
        assert.equal(fs.statSync(archivePath).isFile(), true);

        // Remove blocker immediately: if log() retried sealActiveLog on every line,
        // archivePath would be created as a directory right away.
        fs.unlinkSync(archivePath);
        fakeNow += 4_999;
        for (let i = 0; i < 20; i++) {
            log("info", `cooling-1-${i}-${"b".repeat(80)}`);
        }
        assert.equal(fs.existsSync(archivePath), false, "must skip sealActiveLog throughout the 5s backoff window");

        // Failure #2 at t=5000ms -> doubles backoff to 10s
        fs.writeFileSync(archivePath, "lock-blocker-2");
        fakeNow += 1;
        log("info", "rot-fail-2");
        fs.unlinkSync(archivePath);

        fakeNow += 9_999;
        for (let i = 0; i < 10; i++) {
            log("info", `cooling-2-${i}-${"c".repeat(80)}`);
        }
        assert.equal(fs.existsSync(archivePath), false, "second consecutive failure must double backoff to 10s");

        // Recovery at t=15000ms -> retries, seals successfully, and resets failure streak
        fakeNow += 1;
        log("info", "rot-recover-1");
        assert.ok(fs.existsSync(archivePath) && fs.statSync(archivePath).isDirectory(), "must retry and seal once cooldown expires");
        const gensAfterRecovery = logGenerations(file).filter((g) => !g.active);
        assert.equal(gensAfterRecovery.length, 1, "first successful recovery seals one generation");
        // Wait briefly for the replaced WriteStream's async end() buffer to drain to the sealed file.
        let firstSealed = "";
        for (let attempt = 0; attempt < 50; attempt++) {
            firstSealed = fs.readFileSync(gensAfterRecovery[0]!.path, "utf8");
            if (firstSealed.includes("cooling-1-19-")) break;
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.match(firstSealed, /cooling-1-19-/, "lines logged during backoff must stay durable inside the sealed generation");

        // Reset verification: remove archive dir and put blocker back, cross segmentBytes again,
        // fail once, and verify cooldown starts back at 5s (not 20s).
        rmrf(archivePath);
        fs.writeFileSync(archivePath, "lock-blocker-reset");
        log("info", "seed-reset-" + "d".repeat(300));
        log("info", "rot-fail-after-reset");
        fs.unlinkSync(archivePath);

        fakeNow += 4_999;
        log("info", "cooling-after-reset");
        assert.equal(fs.existsSync(archivePath), false, "fresh failure after reset still enforces 5s cooldown");
        fakeNow += 1;
        log("info", "rot-recover-after-reset");
        assert.ok(fs.existsSync(archivePath) && fs.statSync(archivePath).isDirectory(), "backoff reset to 5s after prior recovery");

        // Cap verification: consecutive failures double (5s, 10s, 20s, 40s) and cap at 60s.
        rmrf(archivePath);
        fs.writeFileSync(archivePath, "lock-blocker-cap");
        log("info", "seed-cap-" + "e".repeat(300));
        for (const stepMs of [0, 5_000, 10_000, 20_000, 40_000]) {
            fakeNow += stepMs;
            log("info", `rot-cap-fail-${stepMs}`);
        }
        fs.unlinkSync(archivePath);
        fakeNow += 59_999;
        log("info", "cooling-at-cap");
        assert.equal(fs.existsSync(archivePath), false, "5th consecutive failure must back off up to 60s cap");
        fakeNow += 1;
        log("info", "rot-recover-after-cap");
        assert.ok(fs.existsSync(archivePath) && fs.statSync(archivePath).isDirectory(), "must retry once 60s capped backoff elapses");

        // All lines logged while blocked remained durable in active/sealed files.
        Date.now = origDateNow;
        await closeLogger();
        const combined = logGenerations(file).map((g) => fs.readFileSync(g.path, "utf8")).join("");
        assert.match(combined, /cooling-at-cap/);
        assert.match(combined, /rot-recover-after-cap/);
    } finally {
        Date.now = origDateNow;
        await closeLogger();
        configureLogRetention(defaultLogRetentionPolicy());
        rmrf(dir);
    }
});
