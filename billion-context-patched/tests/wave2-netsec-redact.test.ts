import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { syncBuiltinESMExports } from "node:module";
import { _directDispatcherForTest, _resetFetchUtilForTest } from "../src/fetch-util.ts";
import {
    _resetUpstreamProxyForTest,
    parseWindowsProxyServer,
    parseWindowsRegistryOutput,
    proxyDispatcher,
} from "../src/upstream-proxy.ts";
import { _resetUpstreamCaForTest, upstreamCaIdentity, upstreamExtraCa } from "../src/upstream-ca.ts";
import {
    _resetTunnelDnsCacheForTest,
    checkTunnelDestination,
    type ResolveHost,
} from "../src/tunnel-guard.ts";
import { setLogCapture } from "../src/logger.ts";
import { redactSecretsInText } from "../src/secret-redact.ts";
import {
    maskPathsForPublish,
    redactForPublish,
    redactSecretsInText as redactLogSecrets,
} from "../src/log-mask.ts";

function findKeepAliveOptions(dispatcher: object): { keepAliveTimeout?: number; keepAliveMaxTimeout?: number } | undefined {
    const queue: object[] = [dispatcher];
    const visited = new Set<object>();
    while (queue.length > 0) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);
        for (const sym of Object.getOwnPropertySymbols(current)) {
            const val = (current as Record<symbol, unknown>)[sym];
            if (!val || typeof val !== "object") continue;
            const rec = val as Record<string, unknown>;
            if (typeof rec.keepAliveTimeout === "number" || typeof rec.keepAliveMaxTimeout === "number") {
                return {
                    keepAliveTimeout: typeof rec.keepAliveTimeout === "number" ? rec.keepAliveTimeout : undefined,
                    keepAliveMaxTimeout: typeof rec.keepAliveMaxTimeout === "number" ? rec.keepAliveMaxTimeout : undefined,
                };
            }
            if (sym.description === "proxy agent" || sym.description === "proxy client") {
                queue.push(val);
            }
        }
    }
    return undefined;
}

function withProfile(profile: string, run: () => void): void {
    const prevProfile = process.env.USERPROFILE;
    const prevHome = process.env.HOME;
    process.env.USERPROFILE = profile;
    delete process.env.HOME;
    try {
        run();
    } finally {
        if (prevProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevProfile;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
    }
}

test("fetch-util: directDispatcher caps keepAliveTimeout (30s) and keepAliveMaxTimeout (45s) below TUN recycle line", () => {
    _resetFetchUtilForTest();
    try {
        const agent = _directDispatcherForTest(60_000);
        const ka = findKeepAliveOptions(agent);
        assert.ok(ka, "direct Agent must expose keep-alive options");
        assert.equal(ka.keepAliveTimeout, 30_000);
        assert.equal(ka.keepAliveMaxTimeout, 45_000);
    } finally {
        _resetFetchUtilForTest();
    }
});

test("upstream-proxy: proxyKeepAliveMaxMs === 0 configures 1ms one-shot keep-alive instead of undici defaults", () => {
    const prev = process.env.BILI_PROXY_KEEPALIVE_MAX_MS;
    _resetUpstreamProxyForTest();
    try {
        process.env.BILI_PROXY_KEEPALIVE_MAX_MS = "0";
        const oneShot = proxyDispatcher("http://127.0.0.1:7890", 30_000);
        assert.ok(oneShot, "expected ProxyAgent for valid proxy URL");
        const kaOneShot = findKeepAliveOptions(oneShot);
        assert.ok(kaOneShot, "ProxyAgent must expose keep-alive options");
        assert.equal(kaOneShot.keepAliveTimeout, 1);
        assert.equal(kaOneShot.keepAliveMaxTimeout, 1);

        process.env.BILI_PROXY_KEEPALIVE_MAX_MS = "25000";
        const capped = proxyDispatcher("http://127.0.0.1:7890", 30_000);
        assert.ok(capped);
        const kaCapped = findKeepAliveOptions(capped);
        assert.equal(kaCapped?.keepAliveTimeout, 25_000);
        assert.equal(kaCapped?.keepAliveMaxTimeout, 25_000);
    } finally {
        if (prev === undefined) delete process.env.BILI_PROXY_KEEPALIVE_MAX_MS;
        else process.env.BILI_PROXY_KEEPALIVE_MAX_MS = prev;
        _resetUpstreamProxyForTest();
    }
});

test("upstream-proxy: parseWindowsProxyServer warns once on SOCKS-only entries and stays quiet when HTTP/HTTPS exists", () => {
    _resetUpstreamProxyForTest();
    const logs: Array<{ level: string; msg: string }> = [];
    setLogCapture((level, msg) => logs.push({ level, msg }));
    try {
        // Mixed with valid HTTP/HTTPS: no warning
        const mixed = parseWindowsProxyServer("http=127.0.0.1:7890;socks=127.0.0.1:7891");
        assert.deepEqual(mixed, { http: "http://127.0.0.1:7890/" });
        assert.equal(logs.length, 0, "valid HTTP proxy must suppress SOCKS warning");

        // Disabled registry entry: no warning
        const disabled = parseWindowsRegistryOutput([
            "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
            "    ProxyEnable    REG_DWORD    0x0",
            "    ProxyServer    REG_SZ    socks=127.0.0.1:1080",
        ].join("\r\n"));
        assert.equal(disabled.enabled, false);
        assert.equal(logs.length, 0, "disabled ProxyEnable must not emit SOCKS warning");

        // SOCKS-only entry: emits warning with Clash/mihomo mixed-port hint, deduplicated
        const socksOnly = parseWindowsProxyServer("socks=127.0.0.1:1080");
        assert.deepEqual(socksOnly, {});
        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.level, "warn");
        assert.match(logs[0]!.msg, /windows-system=socks:\/\/127\.0\.0\.1:1080/);
        assert.match(logs[0]!.msg, /mixed port over http:\/\//);

        // Repeat same scheme: deduplicated
        parseWindowsProxyServer("socks=127.0.0.1:1080");
        assert.equal(logs.length, 1, "repeat SOCKS warning must be deduplicated");

        // socks5= with inline credentials: emits once and redacts password
        const regSocks5 = parseWindowsRegistryOutput([
            "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
            "    ProxyEnable    REG_DWORD    0x1",
            "    ProxyServer    REG_SZ    socks5=alice:TopSecret99@127.0.0.1:7891",
        ].join("\r\n"));
        assert.equal(regSocks5.enabled, true);
        assert.equal(regSocks5.http, undefined);
        assert.equal(regSocks5.https, undefined);
        assert.equal(logs.length, 2);
        assert.match(logs[1]!.msg, /scheme "socks5"/);
        assert.ok(!logs[1]!.msg.includes("TopSecret99"), "SOCKS proxy credentials must be redacted");
    } finally {
        setLogCapture(null);
        _resetUpstreamProxyForTest();
    }
});

test("upstream-ca: auto-merges system and default CA certificates when caFile is unset and degrades cleanly on error", (t) => {
    const prevCaFile = process.env.BILI_CA_FILE;
    delete process.env.BILI_CA_FILE;
    _resetUpstreamCaForTest();
    t.after(() => {
        if (prevCaFile === undefined) delete process.env.BILI_CA_FILE;
        else process.env.BILI_CA_FILE = prevCaFile;
        _resetUpstreamCaForTest();
    });

    assert.equal(upstreamCaIdentity(), "none");
    if (typeof tls.getCACertificates === "function") {
        const systemCerts = tls.getCACertificates("system");
        const defaultCerts = tls.getCACertificates("default");
        const merged = upstreamExtraCa();
        if (systemCerts.length > 0) {
            assert.ok(Array.isArray(merged), "expected merged CA array when system certs exist");
            assert.equal(merged.length, new Set(merged).size, "merged CA list must be deduplicated");
            for (const cert of systemCerts) {
                assert.ok(merged.includes(cert), "every system CA certificate must be included");
            }
            for (const cert of defaultCerts) {
                assert.ok(merged.includes(cert), "every default CA certificate must be included");
            }
            assert.equal(upstreamExtraCa(), merged, "unset identity result must be cached");
        }
    }

    // Older Node / getCACertificates throwing must degrade cleanly to undefined
    _resetUpstreamCaForTest();
    const mock = t.mock.method(tls, "getCACertificates", () => {
        throw new Error("unsupported store type");
    });
    syncBuiltinESMExports();
    try {
        assert.equal(upstreamExtraCa(), undefined);
    } finally {
        mock.mock.restore();
        syncBuiltinESMExports();
        _resetUpstreamCaForTest();
    }
});

test("tunnel-guard: workerFallback defaults off on win32 and respects explicit workerFallback:true", async () => {
    const deadPool: ResolveHost = async () => {
        throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
    };
    const localIps = () => new Set(["127.0.0.1", "::1"]);

    let defaultProbeCalls = 0;
    const defaultVerdict = await checkTunnelDestination("https://win32-default.example/v1", {
        selfPort: 8787,
        clientLoopback: true,
        allowlist: [],
        localIps,
        resolveHost: deadPool,
        resolveBackoffMs: 1,
        workerProbe: async () => {
            defaultProbeCalls++;
            return ["93.184.216.34"];
        },
    });
    if (process.platform === "win32") {
        assert.equal(defaultVerdict.ok, false);
        assert.equal(defaultVerdict.code, "unresolvable");
        assert.equal(defaultProbeCalls, 0, "win32 default must not spawn worker probe");
    } else {
        assert.equal(defaultVerdict.ok, true);
        assert.equal(defaultProbeCalls, 1);
    }

    let explicitProbeCalls = 0;
    const explicitVerdict = await checkTunnelDestination("https://win32-explicit.example/v1", {
        selfPort: 8787,
        clientLoopback: true,
        allowlist: [],
        localIps,
        resolveHost: deadPool,
        resolveBackoffMs: 1,
        workerFallback: true,
        workerProbe: async () => {
            explicitProbeCalls++;
            return ["93.184.216.34"];
        },
    });
    assert.equal(explicitVerdict.ok, true, "explicit workerFallback:true must be honored on every platform");
    assert.equal(explicitProbeCalls, 1);
});

test("tunnel-guard: negative DNS cache short-circuits repeated failures, clears on reset, and recovers after TTL", async () => {
    _resetTunnelDnsCacheForTest();
    const localIps = () => new Set(["127.0.0.1", "::1"]);
    try {
        let calls = 0;
        let shouldFail = true;
        const flaky: ResolveHost = async () => {
            calls++;
            if (shouldFail) throw Object.assign(new Error("EAI_AGAIN"), { code: "EAI_AGAIN" });
            return ["93.184.216.34"];
        };
        const ctx = {
            selfPort: 8787,
            clientLoopback: true,
            allowlist: [] as string[],
            localIps,
            resolveHost: flaky,
            resolveBackoffMs: 1,
            workerFallback: false,
            negativeDnsCacheTtlMs: 60,
        };

        const first = await checkTunnelDestination("https://outage.example/v1", ctx);
        assert.equal(first.ok, false);
        assert.equal(first.code, "unresolvable");
        assert.equal(calls, 3);

        const second = await checkTunnelDestination("https://outage.example/v1", ctx);
        assert.equal(second.ok, false);
        assert.equal(second.code, "unresolvable");
        assert.equal(calls, 3, "second lookup within negative TTL must hit negative cache without retrying");

        // Cache reset must evict negative cache immediately
        _resetTunnelDnsCacheForTest();
        const afterReset = await checkTunnelDestination("https://outage.example/v1", ctx);
        assert.equal(afterReset.ok, false);
        assert.equal(calls, 6, "cache reset must clear negative DNS cache");

        // After TTL expiry, recovery succeeds
        shouldFail = false;
        await new Promise((r) => setTimeout(r, 80));
        const recovered = await checkTunnelDestination("https://outage.example/v1", ctx);
        assert.equal(recovered.ok, true);
        assert.equal(calls, 7);
    } finally {
        _resetTunnelDnsCacheForTest();
    }
});

test("secret-redact: covers PGP blocks, standalone JWT, Google refresh token, vendor tokens, PowerShell, .npmrc, and ODBC idempotently", () => {
    const pgp = [
        `${"-----BEGIN"} PGP PRIVATE KEY BLOCK-----`,
        "lQOYBGXFakePgpPayloadLine0123456789abcdef",
        `${"-----END"} PGP PRIVATE KEY BLOCK-----`,
    ].join("\n");
    const standaloneJwt = [
        "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9",
        "eyJzdWIiOiJ1c2VyMTIzNDUiLCJpYXQiOjE3MDAwMDAwMDB9",
        "StandaloneJwtSig0123456789abcdef",
    ].join(".");
    const refreshTok = ["1//0g", "FakeRefreshToken0123456789abcdef"].join("");
    const npmTok = ["npm", "0123456789abcdefghij1234"].join("_");
    const pypiTok = ["pypi", "AgEIcHlwaS5vcmcFakeToken0123456789"].join("-");
    const dockerPat = ["dckr", "pat", "0123456789abcdefghij_-XY"].join("_");
    const hfTok = ["hf", "AbCdEfGhIjKlMnOpQrStUvWx"].join("_");
    const groqKey = ["gsk", "AbCdEfGhIjKlMnOpQrStUvWx1234"].join("_");
    const openRouterKey = ["sk", "or", "v1", "0123456789abcdef0123456789abcdef"].join("-");
    const psSecret = "CustomPsSecretValue9876";
    const npmrcOpaque = "OpaquePrivateRegistryAuth9876";
    const odbcPass = "RealOdbcPass!9876";
    const singleQuotedSecret = ["SingleQuoted", "Secret", "9876"].join("");
    const unquotedSecret = ["Unquoted", "Secret", "9876"].join("");
    const anotherOdbcPass = ["AnotherOdbc", "Pass", "4321"].join("");

    const raw = [
        pgp,
        `id_token=${standaloneJwt}`,
        `refresh=${refreshTok}`,
        `NPM=${npmTok}`,
        `PYPI=${pypiTok}`,
        `DOCKER=${dockerPat}`,
        `HF=${hfTok}`,
        `GROQ=${groqKey}`,
        `OPENROUTER=${openRouterKey}`,
        `$env:CUSTOM_API_TOKEN = "${psSecret}"`,
        `$env:CUSTOM_SECRET_KEY='${singleQuotedSecret}'`,
        `$env:PLAIN_API_KEY=${unquotedSecret}; echo done`,
        `//private.registry.local/:_authToken=${npmrcOpaque}`,
        `Driver={ODBC Driver 18 for SQL Server};Server=db.local;Uid=sa;Pwd=${odbcPass};Encrypt=yes`,
        `Server=db.local;Database=app;Password=${anotherOdbcPass};TrustServerCertificate=yes`,
    ].join("\n");

    const first = redactSecretsInText(raw);
    assert.equal(first.changed, true);
    for (const secret of [
        "lQOYBGXFakePgpPayloadLine",
        "StandaloneJwtSig0123456789abcdef",
        "FakeRefreshToken0123456789abcdef",
        npmTok,
        pypiTok,
        dockerPat,
        hfTok,
        groqKey,
        openRouterKey,
        psSecret,
        singleQuotedSecret,
        unquotedSecret,
        npmrcOpaque,
        odbcPass,
        anotherOdbcPass,
    ]) {
        assert.ok(!first.text.includes(secret), `secret leaked: ${secret}\n${first.text}`);
    }
    assert.ok(first.text.includes("[REDACTED:private_key_pgp]"));
    assert.ok(first.text.includes("$env:CUSTOM_API_TOKEN = \"[REDACTED:powershell_env_secret:"));
    assert.ok(first.text.includes("; echo done"), "trailing PowerShell statement separator preserved");
    assert.ok(first.text.includes("//private.registry.local/:_authToken=[REDACTED:npmrc_auth_token:"));
    assert.ok(first.text.includes("Pwd=[REDACTED:odbc_password:"));

    // Strict idempotency
    const second = redactSecretsInText(first.text);
    assert.equal(second.changed, false, `second pass was not idempotent:\n${second.text}`);
    assert.equal(second.redactedCount, 0);
    assert.equal(second.text, first.text);

    // Safe placeholders & code expressions must stay untouched
    const safe = [
        "-----BEGIN PGP PRIVATE KEY BLOCK----- unclosed block",
        "$env:MY_API_KEY = $env:OTHER_KEY",
        "$env:MY_API_TOKEN = \"<redacted>\"",
        "$env:MY_PASSWORD = \"undefined\"",
        "//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
        "Server=db;Uid=sa;Pwd=undefined;Encrypt=yes",
        "Server=db;Uid=sa;Password=null;Encrypt=yes",
        "Server=db;Uid=sa;Password=<redacted>;Encrypt=yes",
        "const password = decodeURIComponent(url.password);",
        "if (password == expectedPassword) return true;",
    ].join("\n");
    const safeRes = redactSecretsInText(safe);
    assert.equal(safeRes.changed, false, `false positive redaction:\n${safeRes.text}`);
    assert.equal(safeRes.text, safe);
});

test("log-mask: maskPathsForPublish handles Git Bash, WSL, percent-encoded drive file:///, and Windows 8.3 short paths", () => {
    withProfile(String.raw`C:\Users\ExampleUser`, () => {
        const samples = [
            "gitbash /c/Users/ExampleUser/work/repo",
            "gitbashUpper /C/Users/ExampleUser/work/repo",
            "wsl /mnt/c/Users/ExampleUser/.local/share/bili.db",
            "wslUpper /mnt/C/Users/ExampleUser/.local/share/bili.db",
            "uriLower file:///c%3a/Users/ExampleUser/docs/a.md",
            "uriUpper file:///C%3A/Users/ExampleUser/docs/a.md",
            String.raw`shortDerived C:\Users\EXAMPL~1\AppData\Local\Temp\out.log`,
            String.raw`shortGeneric C:\Users\8F1A~1\AppData\Local\Temp\out.log`,
            "shortFwd C:/Users/ADMINI~1/AppData/Local/Temp/out.log",
            "shortGitBash /c/Users/ADMINI~1/AppData/Local/Temp/out.log",
            "shortWsl /mnt/c/Users/ADMINI~1/AppData/Local/Temp/out.log",
            "shortUri file:///c%3A/Users/ADMINI~1/AppData/Local/Temp/out.log",
            JSON.stringify({ sfn: String.raw`C:\Users\ADMINI~1\AppData\bili.log` }),
        ].join("\n");

        const masked = maskPathsForPublish(samples);
        for (const leaked of ["ExampleUser", "EXAMPL~1", "8F1A~1", "ADMINI~1"]) {
            assert.equal(masked.includes(leaked), false, `leaked ${leaked}:\n${masked}`);
        }
        assert.ok(masked.includes("gitbash ~/work/repo"));
        assert.ok(masked.includes("gitbashUpper ~/work/repo"));
        assert.ok(masked.includes("wsl ~/.local/share/bili.db"));
        assert.ok(masked.includes("wslUpper ~/.local/share/bili.db"));
        assert.ok(masked.includes("uriLower file:///~/docs/a.md"));
        assert.ok(masked.includes("uriUpper file:///~/docs/a.md"));
        assert.ok(masked.includes(String.raw`shortDerived ~\AppData\Local\Temp\out.log`));
        assert.ok(masked.includes(String.raw`shortGeneric ~\AppData\Local\Temp\out.log`));
        assert.ok(masked.includes("shortFwd ~/AppData/Local/Temp/out.log"));
        assert.ok(masked.includes("shortGitBash ~/AppData/Local/Temp/out.log"));
        assert.ok(masked.includes("shortWsl ~/AppData/Local/Temp/out.log"));
        assert.ok(masked.includes("shortUri file:///~/AppData/Local/Temp/out.log"));
        assert.deepEqual(JSON.parse(masked.split("\n").pop()!), { sfn: String.raw`~\AppData\bili.log` });
        assert.equal(maskPathsForPublish(masked), masked, "maskPathsForPublish must stay idempotent");

        // Full publish pipeline on percent-encoded file URL
        const published = redactForPublish("open file:///c%3A/Users/ExampleUser/docs/report.md");
        assert.equal(published.includes("ExampleUser"), false);
        assert.ok(published.includes("~/docs/report.md"));
        assert.equal(redactForPublish(published), published);

        // Boundaries stay untouched
        const untouched = [
            "/c/Users/ExampleUserOther/index.db",
            "/mnt/c/Users/ExampleUserOther/index.db",
            "/d/Users/ExampleUser/index.db",
            "https://api.openai.com/c/Users/ExampleUser/file.json",
            "https://api.openai.com/mnt/c/Users/ExampleUser/file.json",
            String.raw`C:\Users\ADMINI~1Extra\index.db`,
            "https://api.openai.com/C:/Users/ADMINI~1/file.json",
        ].join("\n");
        assert.equal(maskPathsForPublish(untouched), untouched);
    });
});

test("log-mask: redactSecretsInText avoids xai-grok, Basic English prose, and placeholder false positives while masking real secrets", () => {
    const benign = [
        "selected model xai-grok-3, xai-grok-4, xai-grok-3-mini-fast, and xai-grok-4-reasoning",
        "HTTP 401: Basic authentication required (Basic auth / Basic Authentication failed / Basic auth-flow)",
        "token = undefined",
        "token = null",
        "token = true",
        "token = false",
        'token = ""',
        "token = ''",
        "token = none",
        "token = empty",
        "token = <redacted>",
        'api_key: "undefined"',
        "password = undefined",
        "password = <redacted>",
    ].join("\n");
    assert.equal(redactLogSecrets(benign), benign, "benign model names, Basic prose, and placeholder values must stay untouched");

    const realXai = ["xai", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-");
    const realBasic = Buffer.from("user:SuperPass99").toString("base64");
    const realToken = "RealOpaqueToken987654321";
    const sensitive = [
        `xai_key=${realXai}`,
        `Authorization: Basic ${realBasic}`,
        `token = ${realToken}`,
        `Password=RealOdbcSecret99!`,
    ].join("\n");
    const masked = redactLogSecrets(sensitive);
    assert.ok(!masked.includes(realXai), `real xai key leaked: ${masked}`);
    assert.ok(!masked.includes(realBasic), `real Basic credential leaked: ${masked}`);
    assert.ok(!masked.includes(realToken), `real token value leaked: ${masked}`);
    assert.ok(!masked.includes("RealOdbcSecret99"), `real ODBC password leaked: ${masked}`);
    assert.equal(redactLogSecrets(masked), masked, "redactSecretsInText in log-mask must remain strictly idempotent");
});

test("SW-3 secret-redact: gates odbc_password on connection-string context and npmrc_auth_token on realistic tokens", () => {
    // Positive cases: genuine ODBC connection strings & real .npmrc tokens MUST be redacted
    const realOdbc1 = ["Super", "Odbc", "Secret!42"].join("");
    const realOdbc2 = ["Another", "Sql", "Pass#9876"].join("");
    const realNpmrc1 = ["Npmrc", "Opaque", "Token987654"].join("");
    const realNpmrc2 = ["Quoted", "Registry", "Secret4321"].join("");
    const positives = [
        `Data Source=sql.internal;Initial Catalog=prod;User ID=app;Password=${realOdbc1}`,
        `Provider=SQLOLEDB;Server=db01;Trusted_Connection=no;Pwd=${realOdbc2};Encrypt=yes`,
        `//registry.npmjs.org/:_authToken=${realNpmrc1}`,
        `//npm.pkg.github.com/:_authToken="${realNpmrc2}"`,
    ].join("\n");
    const posRes = redactSecretsInText(positives);
    assert.equal(posRes.changed, true);
    for (const secret of [realOdbc1, realOdbc2, realNpmrc1, realNpmrc2]) {
        assert.ok(!posRes.text.includes(secret), `real secret leaked: ${secret}\n${posRes.text}`);
    }
    assert.equal(redactSecretsInText(posRes.text).changed, false, "redaction output must remain strictly idempotent");

    // Negative cases: JS/TS/Python/PowerShell code, docs, regexes, and short placeholders MUST stay untouched
    const safeCode = [
        "const password = userInput;",
        "let pwd = process.cwd();",
        "var password = rawSecretInput;",
        "const server = 'db'; const password = myVar;",
        "this.server = cfg.host; this.password = cfg.pass;",
        "password = get_user_password",
        "pwd = os.getcwd()",
        "$pwd = Get-Location; Write-Host $pwd",
        "// ODBC connection string passwords (Password=... / Pwd=...)",
        "// .npmrc authToken entries (//registry/:_authToken=...)",
        "const npmrcRe = /(:_authToken=)([\"']?)([^\\s\"']+)\\2/g;",
        "//registry.npmjs.org/:_authToken=short",
        "//registry.npmjs.org/:_authToken=........",
        "//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
    ].join("\n");
    const safeRes = redactSecretsInText(safeCode);
    assert.equal(safeRes.changed, false, `false positive redaction in code/docs:\n${safeRes.text}`);
    assert.equal(safeRes.text, safeCode);

    // Self-check: secret-redact.ts source code itself must NEVER trigger false-positive redactions
    const selfPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/secret-redact.ts");
    const selfSrc = readFileSync(selfPath, "utf8");
    const selfRes = redactSecretsInText(selfSrc);
    assert.equal(selfRes.changed, false, "secret-redact.ts must never redact its own source code");
});
