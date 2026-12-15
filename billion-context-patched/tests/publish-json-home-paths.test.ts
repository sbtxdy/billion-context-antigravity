import assert from "node:assert/strict";
import { test } from "node:test";
import { isMaskHostsEnabled, maskIpsForPublish, maskPathsForPublish, redactForPublish, setMaskHostsEnabled } from "../src/log-mask.js";

function withProfile(profile: string, run: () => void): void {
    const previous = process.env.USERPROFILE;
    process.env.USERPROFILE = profile;
    try {
        run();
    } finally {
        if (previous === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = previous;
    }
}

test("publish redaction removes Windows homes from serialized configuration values", () => {
    withProfile(String.raw`C:\Users\ExampleUser`, () => {
        const config = JSON.stringify({ network: { caFile: String.raw`C:\Users\ExampleUser\certs\relay.pem` } });
        const masked = redactForPublish(config);
        assert.equal(masked.includes("ExampleUser"), false);
        assert.deepEqual(JSON.parse(masked), { network: { caFile: String.raw`~\certs\relay.pem` } });
    });
});

test("raw and JSON-escaped home spellings can occur in the same report", () => {
    withProfile(String.raw`C:\Users\ExampleUser`, () => {
        const raw = String.raw`C:\Users\ExampleUser\cache\index.db`;
        const serialized = JSON.stringify({ file: raw });
        assert.equal(maskPathsForPublish(`open ${raw}\n${serialized}`), `open ~\\cache\\index.db\n${JSON.stringify({ file: String.raw`~\cache\index.db` })}`);
    });
});

test("JSON-escaped quotes in a home name do not escape the publish boundary", () => {
    withProfile('/srv/users/example"user', () => {
        const serialized = JSON.stringify({ file: '/srv/users/example"user/cache/index.db' });
        const masked = maskPathsForPublish(serialized);
        assert.deepEqual(JSON.parse(masked), { file: "~/cache/index.db" });
    });
});

test("escaped home matching retains sibling and relative path boundaries", () => {
    withProfile(String.raw`C:\Users\ExampleUser`, () => {
        const siblings = JSON.stringify({
            sibling: String.raw`C:\Users\ExampleUserOther\index.db`,
            relative: String.raw`prefixC:\Users\ExampleUser\index.db`,
            other: String.raw`D:\Users\ExampleUser\index.db`,
        });
        assert.equal(maskPathsForPublish(siblings), siblings);
    });
});

test("publish path redaction remains idempotent and keeps ordinary URL paths", () => {
    withProfile("/home/exampleuser", () => {
        const text = 'https://api.openai.com/home/exampleuser/file.json {"file":"/home/exampleuser/cache/index.db"}';
        const masked = maskPathsForPublish(text);
        assert.equal(masked, 'https://api.openai.com/home/exampleuser/file.json {"file":"~/cache/index.db"}');
        assert.equal(maskPathsForPublish(masked), masked);
    });
});

test("AC-R3-S3: Windows path redaction covers backslash, forward-slash, lowercase, file:///, JSON-escaped, and CJK username variants idempotently", () => {
    withProfile("C:\\Users\\识宝", () => {
        const samples = [
            "open C:\\Users\\识宝\\AppData\\bili.log",
            "open C:/Users/识宝/AppData/bili.log",
            "open c:\\users\\识宝\\cache\\index.db",
            "open c:/users/识宝/cache/index.db",
            "uri file:///C:/Users/识宝/docs/report.md",
            "uri file:///c:/users/识宝/docs/report.md",
            "uri file:///C:/Users/%E8%AF%86%E5%AE%9D/docs/report.md",
            JSON.stringify({
                back: "C:\\Users\\识宝\\certs\\ca.pem",
                fwd: "C:/Users/识宝/certs/ca.pem",
                lower: "c:\\users\\识宝\\certs\\ca.pem",
                fileUri: "file:///C:/Users/识宝/certs/ca.pem",
            }),
        ].join("\n");

        const maskedPaths = maskPathsForPublish(samples);
        assert.equal(maskedPaths.includes("识宝"), false, `maskPathsForPublish leaked CJK username:\n${maskedPaths}`);
        assert.equal(maskedPaths.includes("%E8%AF%86%E5%AE%9D"), false, `maskPathsForPublish leaked percent-encoded CJK username:\n${maskedPaths}`);
        assert.ok(maskedPaths.includes("open ~\\AppData\\bili.log"));
        assert.ok(maskedPaths.includes("open ~/AppData/bili.log"));
        assert.ok(maskedPaths.includes("open ~\\cache\\index.db"));
        assert.ok(maskedPaths.includes("open ~/cache/index.db"));
        assert.ok(maskedPaths.includes("uri file:///~/docs/report.md"));
        assert.equal(maskPathsForPublish(maskedPaths), maskedPaths, "maskPathsForPublish must be idempotent");

        const jsonLine = maskedPaths.split("\n").pop()!;
        assert.deepEqual(JSON.parse(jsonLine), {
            back: "~\\certs\\ca.pem",
            fwd: "~/certs/ca.pem",
            lower: "~\\certs\\ca.pem",
            fileUri: "file:///~/certs/ca.pem",
        });

        // Full publish pipeline (secrets -> URLs -> paths) must also redact file:///C:/Users/识宝/... without leaking percent-encoded bytes
        const full = redactForPublish("see file:///C:/Users/识宝/docs/report.md and C:/Users/识宝/bili.log");
        assert.equal(full.includes("识宝"), false, `redactForPublish leaked CJK username: ${full}`);
        assert.equal(full.includes("%E8%AF%86%E5%AE%9D"), false, `redactForPublish leaked percent-encoded username: ${full}`);
        assert.ok(full.includes("~/docs/report.md"), `expected ~ path in file URL: ${full}`);
        assert.ok(full.includes("~/bili.log"), `expected ~ path in forward-slash path: ${full}`);
        assert.equal(redactForPublish(full), full, "redactForPublish must be idempotent");

        // Boundaries: sibling usernames, other drive letters, prefixed tokens, and ordinary HTTP(S) URLs stay untouched
        const untouched = [
            "C:\\Users\\识宝Other\\index.db",
            "C:/Users/识宝2/index.db",
            "D:\\Users\\识宝\\index.db",
            "prefixC:\\Users\\识宝\\index.db",
            "https://api.openai.com/C:/Users/识宝/file.json",
        ].join("\n");
        assert.equal(maskPathsForPublish(untouched), untouched, "non-matching siblings and HTTP(S) URL paths must remain untouched");
    });

    // POSIX homes remain case-sensitive so /home/alice is not conflated with /home/Alice
    const prevHome = process.env.HOME;
    process.env.HOME = "/home/AliceCase";
    try {
        assert.equal(maskPathsForPublish("/home/AliceCase/db /home/alicecase/db"), "~/db /home/alicecase/db");
    } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
    }
});

test("logger file sink and storageStatusWire redact local username home paths", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { configureLogger, closeLogger, log } = await import("../src/logger.js");
    const {
        _resetStorageRuntimeStatusForTest,
        recordBackupOutcome,
        recordIntegrityOutcome,
        recordRequestedMode,
        recordSidecarOpenFailure,
        storageStatusWire,
    } = await import("../src/storage/runtime-status.js");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-log-home-redact-"));
    const logFile = path.join(dir, "bili.log");
    const fakeProfile = String.raw`C:\Users\TestOwnerName`;
    try {
        withProfile(fakeProfile, () => {
            configureLogger(logFile);
            log("info", `[storage] background quick_check started for ${fakeProfile}\\.local\\share\\billion-context\\sessions/index.db`);
            log("info", `[admin] POST /__bili/storage/backup — ok=true path=${fakeProfile}\\.local\\share\\billion-context\\sessions\\backups\\index.db`);
            _resetStorageRuntimeStatusForTest();
            recordRequestedMode("full", false);
            recordSidecarOpenFailure(`${"A".repeat(70)}${fakeProfile}\\.local\\share\\billion-context\\sessions\\index.db ${"B".repeat(90)}`);
            recordIntegrityOutcome(`${fakeProfile}\\.local\\share\\billion-context\\sessions/index.db`, true, 0, "verdict cache hit");
            recordBackupOutcome(`${fakeProfile}\\.local\\share\\billion-context\\sessions\\backups\\index.db`, 4096);
            const wire = storageStatusWire();
            assert.ok(wire.reason && !wire.reason.includes("TestOwnerName"), `status reason must redact home path before 78-char truncation: ${wire.reason}`);
            assert.equal(wire.integrity?.detail?.includes("TestOwnerName"), false, `status integrity.detail leaked username: ${wire.integrity?.detail}`);
            assert.equal(wire.integrity?.detail, "~\\.local\\share\\billion-context\\sessions/index.db: verdict cache hit");
            assert.equal(wire.backup?.lastPath.includes("TestOwnerName"), false, `status backup.lastPath leaked username: ${wire.backup?.lastPath}`);
            assert.equal(wire.backup?.lastPath, "~\\.local\\share\\billion-context\\sessions\\backups\\index.db");
        });
        await closeLogger();
        const content = fs.readFileSync(logFile, "utf8");
        assert.equal(content.includes("TestOwnerName"), false, `bili.log leaked username:\n${content}`);
        assert.ok(content.includes("~\\.local\\share\\billion-context\\sessions/index.db"), `expected masked quick_check path in bili.log:\n${content}`);
        assert.ok(content.includes("path=~\\.local\\share\\billion-context\\sessions\\backups\\index.db"), `expected masked backup path in bili.log:\n${content}`);
    } finally {
        await closeLogger().catch(() => {});
        _resetStorageRuntimeStatusForTest();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("redactForPublish unconditionally masks bare private IPs even when maskHosts is disabled, while preserving loopback and Chromium UA versions idempotently", () => {
    const prevMaskHosts = isMaskHostsEnabled();
    setMaskHostsEnabled(false);
    try {
        const sample = "connect ETIMEDOUT 192.168.1.50:8443 via 10.0.0.5 (local 127.0.0.1:8787, ipv6 [2001:db8::1]:8443 and [::1]:8787, ua Mozilla/5.0 Chrome/134.0.0.0)";
        const masked = redactForPublish(sample);
        assert.equal(masked.includes("192.168.1.50"), false, `leaked bare IPv4 192.168.1.50: ${masked}`);
        assert.equal(masked.includes("10.0.0.5"), false, `leaked bare IPv4 10.0.0.5: ${masked}`);
        assert.equal(masked.includes("2001:db8::1"), false, `leaked bracketed IPv6: ${masked}`);
        assert.ok(masked.includes("ETIMEDOUT <private-host>:8443 via <private-host>"), `expected masked private IPv4s: ${masked}`);
        assert.ok(masked.includes("[<private-host>]:8443"), `expected masked bracketed IPv6: ${masked}`);
        assert.ok(masked.includes("127.0.0.1:8787"), `loopback IPv4 must be preserved: ${masked}`);
        assert.ok(masked.includes("[::1]:8787"), `loopback IPv6 must be preserved: ${masked}`);
        assert.ok(masked.includes("Chrome/134.0.0.0"), `Chromium UA version must not be mistaken for IP: ${masked}`);
        assert.equal(redactForPublish(masked), masked, "redactForPublish must be idempotent");

        const ipOnly = maskIpsForPublish("connect ETIMEDOUT 192.168.1.50:8443 via 10.0.0.5 Chrome/134.0.0.0 127.0.0.1:8787");
        assert.equal(ipOnly, "connect ETIMEDOUT <private-host>:8443 via <private-host> Chrome/134.0.0.0 127.0.0.1:8787");
        assert.equal(maskIpsForPublish(ipOnly), ipOnly, "maskIpsForPublish must be idempotent");

        // Slash-prefixed path IPs (not product/version tokens) must still be scrubbed
        const pathIp = redactForPublish("GET /10.0.0.5 https://internal.corp/10.0.0.6/v1 Chrome/134.0.0.0");
        assert.equal(pathIp.includes("10.0.0.5"), false, `leaked path IP 10.0.0.5: ${pathIp}`);
        assert.equal(pathIp.includes("10.0.0.6"), false, `leaked URL path IP 10.0.0.6: ${pathIp}`);
        assert.ok(pathIp.includes("Chrome/134.0.0.0"), `Chrome UA version must remain intact: ${pathIp}`);
    } finally {
        setMaskHostsEnabled(prevMaskHosts);
    }
});
