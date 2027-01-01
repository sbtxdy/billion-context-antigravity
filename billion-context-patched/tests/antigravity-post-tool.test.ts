import assert from "node:assert/strict";
import test from "node:test";
import { defaultCountTokens } from "acp-kernel";
import { postToolUse } from "../src/antigravity-search.ts";
import { compactCommandLines } from "../src/command-lines.ts";

const path = "D:\\example directory\\src\\匹配搜索日志文件.ts:";
const rows = Array.from({ length: 46 }, (_, i) => (i + 1) + ":7:语句 " + i + ":12:23  ");
const command = "rg -nH --column 语句 src";
const header = "Command exited with code 0.\n\nCommand output:\n";
const result = header + rows.map(row => path + row).join("\r\n") + "\r\n";
const toolCall = { id: "hook-call", name: "run_command", args: { CommandLine: command } };
const payload = { hookEventName: "PostToolUse", error: "", toolCall, result };

test("native search hook retains byte-for-byte matches and is a no-op on repeat or at the proxy", () => {
    const out = postToolUse(payload);
    const view = out.overwriteResult;
    assert.equal(view, header + [path, ...rows, ""].join("\r\n"));
    assert.deepEqual(postToolUse({ ...payload, error: null }), out);
    assert.ok(defaultCountTokens(view!) < defaultCountTokens(result));
    const [file, ...suffixes] = view!.slice(header.length).split("\r\n");
    assert.equal(header + suffixes.map(row => row ? file + row : row).join("\r\n"), result);
    assert.deepEqual(postToolUse({ ...payload, result: view }), {});
    assert.equal(compactCommandLines(command, view!), undefined);
    assert.equal(postToolUse({ ...payload, result: result.replace("Command output:", " Command output:") }).overwriteResult,
        view!.replace("Command output:", " Command output:"));
});

test("rg file filters keep numbered output eligible without counting filter values as flags or patterns", () => {
    const run = (CommandLine: string) => postToolUse({ ...payload, toolCall: { ...toolCall, args: { CommandLine } } });
    const expected = header + [path, ...rows, ""].join("\r\n");
    for (const filter of ['--glob="*.ts"', "-g'!build dir/**'", "-g*.ts", "--iglob=*.TS", "--type=ts", "-tts", "-Tjs", "--type-not js"]) {
        assert.equal(run("rg -nH --column " + filter + " 语句 src").overwriteResult, expected, filter);
    }
    for (const cmd of ['rg --glob="-n" 语句 src', "rg -n --type=ts", 'rg -n -g"unclosed 语句', 'rg -n --glob="*.ts" 语句 | more']) {
        assert.deepEqual(run(cmd), {}, cmd);
    }
});

test("numbered code, environment, JSON and YAML credentials never enter hook output", () => {
    for (const assignment of [
        "\uFEFFAPI_KEY=", "  - API_KEY=", "api_key: ", '  "api_key": "', "const API_KEY = ",
        "process.env.API_KEY = ", "export 'API_KEY=", "declare -x API_KEY=", "FOO=1 API_KEY=",
        "${env:API_KEY}=", "  private-key: ", '  "access_token": "',
        "Authorization: Basic ", '  "authorization": "Bearer ', "Proxy-Authorization: Basic ",
        "Cookie: sid=", "Set-Cookie: sid=",
    ]) {
        const value = result.replace("语句", () => assignment + "synthetic-value-123456");
        assert.deepEqual(postToolUse({ ...payload, result: value }), {}, assignment);
    }
    for (const file of [".env", ".env.local", ".npmrc", ".netrc", "id_rsa", "id_ed25519"]) {
        assert.deepEqual(postToolUse({ ...payload, result: result.replaceAll(path, "D:\\repo\\" + file + ":") }), {});
    }
});

test("native hook declines ambiguous results, other tools, async work and non-search commands", () => {
    const cargo = Array.from({ length: 50 }, (_, i) => "test module::case_" + i + " ... ok").join("\n");
    const secret = ["synthetic", "88187236", "tokenTEST", "8239645"].join("");
    const change = (args: object) => ({ ...payload, toolCall: { ...toolCall, args: { ...toolCall.args, ...args } } });
    for (const input of [
        null, [], true, {}, { ...payload, hookEventName: "PreToolUse" },
        { ...payload, toolCall: { ...toolCall, name: "call_mcp_tool" } },
        { ...payload, error: "failed" }, { ...payload, error: false }, { ...payload, result: result.replace("code 0.", "code 1.") },
        { ...payload, result: result.replace(header, "") }, { ...payload, result: rows },
        { ...payload, result: result + "not a search result" }, { ...payload, result: result.replace("语句", "Bearer " + secret) },
        ...["API_KEY", "API_KEY_PROD", "SECRET_KEY_BASE", "MYTOKEN", "set API_KEY", 'set "API_KEY', "$env:MY_TOKEN", "export API_KEY"]
            .map(key => ({ ...payload, result: result.replace("语句", key + "=" + secret) })),
        { ...payload, result: result.replace("语句", "//registry.example/:_authToken=" + secret) },
        { ...payload, result: result.replace("语句", "-----BEGIN " + "PRIVATE KEY-----") },
        { ...payload, result: header + "f:1:a\nf:2:b" }, { ...payload, result: result.repeat(500) },
        change({ IsDaemon: true }), change({ CommandLine: command + " | sort" }),
        { ...change({ CommandLine: "cargo test" }), result: header + cargo },
    ]) assert.deepEqual(postToolUse(input), {});
});
