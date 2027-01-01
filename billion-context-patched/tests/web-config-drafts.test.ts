import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleConfigGet, handleConfigPut } from "../src/web/api.ts";
import { WEB_CLIENT, parseConfigDraft } from "../src/web/client.ts";
import { runWebClient, type El } from "./web-trajectory-harness.ts";

type Config = { debug?: boolean; billing?: { prices: Record<string, { input: number; output?: number }> } };
const base = { billing: { prices: { demo: { input: 6, output: 30 } } } };
function fixture(t: test.TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "bili-config-ux-"));
    const file = join(dir, "config.json");
    const previous = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = file;
    t.after(() => {
        if (previous === undefined) delete process.env.BILI_CONFIG_FILE;
        else process.env.BILI_CONFIG_FILE = previous;
        rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(file, JSON.stringify(base));
    const read = () => parseConfigDraft(readFileSync(file, "utf8")) as Config;
    async function request(body?: object) {
        let status = 0, text = "";
        const res = {
            writeHead(code: number) { status = code; },
            end(s: string) { text = s; },
        } as unknown as ServerResponse;
        if (body) await handleConfigPut(Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage, res);
        else await handleConfigGet(res);
        return { status, ok: status === 200, json: async () => JSON.parse(text) as Record<string, unknown> };
    }
    return { read, file, request };
}

test("configuration revision rejects stale whole-file and structured writes while legacy clients still work", async (t) => {
    const { read, request } = fixture(t);
    const { revision } = await (await request()).json();
    assert.equal(typeof revision, "string");
    assert.equal((await request({ revision, billing: { prices: { demo: { input: 9 } } } })).status, 200);
    for (const update of [{ file: "{}" }, { billing: { prices: {} } }]) {
        assert.equal((await request({ revision, ...update })).status, 409);
        assert.equal(read().billing?.prices.demo?.input, 9);
    }
    assert.equal((await request({ file: "{}" })).status, 200);
    assert.deepEqual(read(), {});
});

test("quick saves preserve JSONC, unrelated fields and array edits, and never write rejected values", async t => {
    const { read, file, request } = fixture(t);
    const raw = '// keep this note\n{\n  "debug": true,\n  "compress": { "protectedTools": ["old"], "minSummaryLength": 50 },\n  "extra": { "opaque": true },\n}\n';
    writeFileSync(file, raw);
    const { revision } = await (await request()).json();
    const update = (value: object) => request({ file: JSON.stringify(value), revision, preserveComments: true });
    assert.equal((await update({ port: -1 })).status, 400);
    assert.equal(readFileSync(file, "utf8"), raw);
    const next = { compress: { protectedTools: ["read", "edit"], minSummaryLength: 0 }, extra: { opaque: true }, imageRescale: false };
    assert.equal((await update(next)).status, 200);
    assert.deepEqual(read(), next);
    const saved = readFileSync(file, "utf8");
    assert.match(saved, /keep this note/);
    assert.equal((await update({})).status, 409);
    assert.equal(readFileSync(file, "utf8"), saved);
    const manual = '// revised\n{ "debug": true, }\n';
    assert.equal((await request({ file: manual, revision: (await (await request()).json()).revision })).status, 200);
    assert.equal(readFileSync(file, "utf8"), manual);
});

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise<void>(r => setImmediate(r)); };

async function editor(t: test.TestContext, pricing: "ready" | "failed" | "loading" = "ready", holdConfig = false) {
    const { read, request, file } = fixture(t);
    let release = () => {};
    const held = new Promise<void>(done => { release = done; });
    t.after(release);
    let writes = 0, reloads = 0, reads = 0;
    const questions: string[] = [];
    const state = { pricing, holdConfig, failConfig: false, invalidConfig: false, invalidSave: false, staleSave: false, agree: false };
    const { els, document, navigate } = runWebClient({
        hash: "#/config",
        confirm: msg => { questions.push(msg); return state.agree; },
        script: `
            const make = document.createElement;
            document.createTextNode = text => ({ textContent: text });
            document.createElement = tag => {
                const el = make(tag);
                el.append = (...children) => children.forEach(c => el.appendChild(c));
                Object.defineProperty(el, "parentElement", { get: () => el._parent });
                return el;
            };
            ${WEB_CLIENT}`,
        fetchImpl: async (url, init) => {
            const opts = init as { method?: string; body?: string };
            if (url.endsWith("/config") && opts.method === "PUT") {
                writes++;
                if (state.invalidSave) return { ok: true, status: 200, json: async () => null };
                if (state.staleSave) return { ok: true, status: 200, json: async () => ({ ok: true }) };
                return request(JSON.parse(opts.body!));
            }
            if (url.endsWith("/config") && state.holdConfig) await held;
            if (url.endsWith("/config") && !state.failConfig) {
                reads++;
                if (state.invalidConfig) return { ok: true, status: 200, json: async () => ({}) };
                return request();
            }
            if (url.endsWith("/config/reload")) reloads++;
            if (url.endsWith("/pricing") && state.pricing === "loading") await held;
            if (url.endsWith("/config") || (url.endsWith("/pricing") && state.pricing === "failed")) {
                return { ok: false, status: 503, json: async () => ({ error: "offline" }) };
            }
            const overrides = read().billing?.prices ?? {};
            return { ok: true, status: 200, json: async () => url.endsWith("/pricing")
                ? { models: [{ model: "demo", override: overrides.demo }], overrides } : { ok: true } };
        },
    });
    const el = (id: string) => document.getElementById(id) as El & { disabled: boolean };
    // Only the price editor renders inputs through innerHTML. Supply the matching row on each render.
    let fields: Record<string, { value: string }> = {};
    const pricingFields = el("pricing-fields");
    let markup = "";
    Object.defineProperty(pricingFields, "innerHTML", {
        get: () => markup,
        set(value: string) {
            markup = value;
            fields = Object.fromEntries([...value.matchAll(/data-f="(\w+)" value="([^"]*)"/g)].map(m => [m[1], { value: m[2] }]));
        },
    });
    pricingFields.querySelectorAll = (sel) => sel === ".price-row" && fields.input ? [{
        getAttribute: () => "demo",
        querySelector: (selector: string) => fields[selector.split('"')[1]!],
    } as unknown as El] : [];
    const edit = (value: string) => { el("cfg-file-edit").value = value; el("cfg-file-edit").dispatch("input"); };
    const price = (v: string) => { fields.input!.value = v; pricingFields.dispatch("input"); };
    const toggleDebug = () => {
        const controls = (node: El): El[] => [node, ...(node.children ?? []).flatMap(controls)];
        const input = controls(el("quick-fields")).findLast(n => n.id === "quick-debug") as El & { checked: boolean };
        assert.ok(input);
        input.checked = !input.checked;
        input.dispatch("change");
    };
    const click = async (id: string) => { el(id).click(); await flush(); };
    const go = async (hash: string) => { navigate(hash); await flush(); };
    const notices = () => (els.get("toast-host")?.children || []).map(c => c.textContent);
    await flush();
    return { el, edit, price, toggleDebug, click, go, notices, read, file, state, release, questions, writes: () => writes, reloads: () => reloads,
        input: () => fields.input?.value, reads: () => reads };
}

test("first config read withholds empty editors, exposes failure and reveals populated fields on retry", async t => {
    const e = await editor(t, "ready", true);
    assert.equal(e.el("page-config").hidden, false);
    assert.equal(e.el("cfg-loading").hidden, false);
    assert.equal(e.el("cfg-editors").hidden, true);
    assert.equal(e.el("save-quick").disabled, true);
    e.state.failConfig = true;
    e.release();
    await flush();
    assert.equal(e.el("cfg-loading").hidden, true);
    assert.equal(e.el("cfg-parse-error").hidden, false);
    assert.equal(e.el("retry-config").hidden, false);
    assert.equal(e.el("save-file").disabled, true);
    e.state.failConfig = false;
    await e.click("retry-config");
    assert.equal(e.el("cfg-editors").hidden, false);
    assert.equal(e.el("cfg-parse-error").hidden, true);
    assert.equal(e.el("save-quick").disabled, false);
    assert.equal(e.el("cfg-file-edit").value, JSON.stringify(base));
    assert.equal(e.input(), "6");
});

test("slow or failed pricing cannot erase overrides, retry unlocks editing and clearing all requires confirmation", async (t) => {
    const e = await editor(t, "loading");
    assert.equal(e.el("save-pricing").disabled, true);
    await e.click("save-pricing");
    assert.equal(e.writes(), 0);
    e.state.pricing = "failed";
    e.release();
    await flush();
    assert.equal(e.el("retry-pricing").hidden, false);
    assert.equal(e.el("save-pricing").disabled, true);
    await e.click("save-pricing");
    assert.equal(e.writes(), 0);
    e.state.pricing = "ready";
    await e.click("retry-pricing");
    assert.equal(e.input(), "6");
    assert.equal(e.el("save-pricing").disabled, false);
    e.price("");
    await e.click("save-pricing");
    assert.equal(e.writes(), 0, "partial row must be rejected before clear");
    assert.equal(e.questions.length, 0);
    const output = e.el("pricing-fields").querySelectorAll(".price-row")[0]!.querySelector('[data-f="output"]') as unknown as { value: string };
    output.value = "";
    e.el("pricing-fields").dispatch("input");
    await e.click("save-pricing");
    assert.equal(e.questions.length, 1);
    assert.deepEqual(e.read(), base);
    e.state.agree = true;
    await e.click("save-pricing");
    assert.equal(e.writes(), 1);
    assert.equal(e.read().billing, undefined);
});

for (const first of ["save-pricing", "save-quick"]) {
    test("saving one card keeps edits from the other card, first " + first, async t => {
        const e = await editor(t);
        e.toggleDebug();
        e.price("9");
        await e.click(first);
        assert.equal(e.read().billing?.prices.demo?.input, first === "save-pricing" ? 9 : 6);
        await e.click(first === "save-pricing" ? "save-quick" : "save-pricing");
        assert.equal(e.writes(), 2);
        assert.equal(e.read().billing?.prices.demo?.input, 9);
        assert.equal(e.read().debug, true);
    });
}

test("saving quick settings during a slow pricing refresh cannot strand the pricing controls", async t => {
    const e = await editor(t);
    e.toggleDebug();
    e.price("9");
    e.state.pricing = "loading";
    await e.click("save-pricing");
    assert.equal(e.el("save-pricing").disabled, true);
    await e.click("save-quick");
    e.state.pricing = "ready";
    e.release();
    await flush();
    assert.equal(e.el("save-pricing").disabled, false);
    assert.equal(e.input(), "9");
    assert.equal(e.read().debug, true);
});

test("quick controls require consent before stripping a manually added comment", async t => {
    const e = await editor(t);
    const draft = "// edited note\n" + JSON.stringify(base);
    e.edit(draft);
    e.toggleDebug();
    assert.equal(e.questions.length, 1);
    assert.equal(e.el("cfg-file-edit").value, draft);
    await e.click("save-file");
    assert.equal(readFileSync(e.file, "utf8"), draft + "\n");
});

test("same-field concurrent edits cannot silently replace a newly persisted price", async t => {
    const e = await editor(t);
    e.edit('{"billing":{"prices":{"demo":{"input":7,"output":30}}}}');
    e.price("9");
    await e.click("save-pricing");
    await e.click("save-file");
    assert.equal(e.read().billing?.prices.demo?.input, 9);
    assert.equal(e.writes(), 1);
    assert.equal(e.questions.length, 1);
    assert.ok(e.el("cfg-file-edit").value.includes("7"));
    assert.match(e.questions[0]!, /输入 .*已保存 9.*草稿 7/);
});

test("pricing conflicts identify both values when the file was saved first", async t => {
    const e = await editor(t);
    e.edit('{"billing":{"prices":{"demo":{"input":7,"output":30}}}}');
    e.price("9");
    await e.click("save-file");
    await e.click("save-pricing");
    assert.equal(e.input(), "9");
    assert.equal(e.read().billing?.prices.demo?.input, 7);
    assert.match(e.questions[0]!, /输入 .*已保存 7.*草稿 9/);
    e.state.agree = true;
    await e.click("save-pricing");
    assert.equal(e.read().billing?.prices.demo?.input, 9);
});

test("conflict prompts show safe boolean values but no addresses, arbitrary keys or unrelated numbers", async t => {
    const e = await editor(t);
    const draft = JSON.stringify({ ...base, debug: true, upstreamProxy: "http://draft.invalid", extra: { "custom-label": 12345 } });
    e.edit(draft);
    writeFileSync(e.file, JSON.stringify({ ...base, debug: false, upstreamProxy: "http://saved.invalid", extra: { "custom-label": 67890 } }));
    await e.go("#/logs");
    await e.go("#/config");
    await e.click("save-file");
    assert.equal(e.writes(), 0);
    assert.equal(e.el("cfg-file-edit").value, draft);
    assert.match(e.questions[0]!, /debug.*已保存 false.*草稿 true/);
    assert.match(e.questions[0]!, /其他重叠/);
    assert.doesNotMatch(e.questions[0]!, /upstreamProxy|invalid|custom-label|12345|67890/);
});

test("drafts survive navigation and failed reloads; discarding edits is explicit", async t => {
    const e = await editor(t);
    const draft = "// note\n" + JSON.stringify({ ...base, debug: true });
    e.edit(draft);
    e.price("8");
    await e.go("#/logs");
    assert.equal(e.el("page-config").hidden, true);
    e.state.holdConfig = true;
    await e.go("#/config");
    assert.equal(e.el("page-config").hidden, false);
    assert.equal(e.el("cfg-loading").hidden, false);
    assert.equal(e.el("cfg-editors").hidden, false);
    assert.equal(e.el("cfg-file-edit").disabled, true);
    assert.equal(e.el("cfg-file-edit").value, draft);
    assert.equal(e.el("save-pricing").disabled, true);
    assert.equal(e.input(), "8");
    e.release();
    await flush();
    assert.equal(e.el("cfg-loading").hidden, true);
    assert.equal(e.el("cfg-file-edit").disabled, false);
    assert.equal(e.reads(), 2);
    assert.equal(e.el("cfg-file-edit").value, draft);
    assert.equal(e.input(), "8");
    await e.click("reload-config-disk");
    assert.equal(e.reloads(), 0);
    assert.equal(e.el("cfg-file-edit").value, draft);
    e.state.agree = true;
    e.state.failConfig = true;
    await e.click("reload-config-disk");
    assert.equal(e.el("cfg-file-edit").value, draft);
    assert.equal(e.input(), "8");
    e.state.failConfig = false;
    await e.click("discard-config");
    assert.equal(e.el("cfg-file-edit").value, JSON.stringify(base));
    assert.equal(e.input(), "6");
});

test("unconfirmed save stays dirty and stale external file changes never get overwritten", async t => {
    const e = await editor(t);
    const draft = JSON.stringify({ ...base, debug: true });
    e.edit(draft);
    e.state.invalidSave = true;
    await e.click("save-file");
    assert.ok(!e.notices().some(message => message.includes("已保存")));
    assert.equal(e.el("cfg-file-edit").value, draft);
    e.state.invalidSave = false;
    assert.equal(e.el("retry-config").hidden, false);
    await e.click("retry-config");
    e.state.staleSave = true;
    await e.click("save-file");
    assert.ok(!e.notices().some(message => message.includes("已保存")));
    assert.equal(e.el("cfg-file-edit").value, draft);
    e.state.staleSave = false;
    await e.click("retry-config");
    writeFileSync(e.file, '{"port":9123}');
    await e.click("save-file");
    assert.equal(readFileSync(e.file, "utf8"), '{"port":9123}');
    assert.equal(e.writes(), 3);
    assert.equal(e.el("cfg-file-edit").value, draft);
});

test("an incomplete config response cannot unlock saves or replace existing drafts", async t => {
    const e = await editor(t);
    const draft = JSON.stringify({ ...base, debug: true });
    e.edit(draft);
    e.state.invalidConfig = true;
    await e.go("#/logs");
    await e.go("#/config");
    assert.equal(e.el("save-file").disabled, true);
    assert.equal(e.el("save-pricing").disabled, true);
    await e.click("save-file");
    assert.equal(e.writes(), 0);
    e.state.invalidConfig = false;
    await e.click("retry-config");
    assert.equal(e.el("cfg-file-edit").value, draft);
    await e.click("save-file");
    assert.equal(e.read().debug, true);
});
