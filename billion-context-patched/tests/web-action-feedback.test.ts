import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { WEB_CLIENT } from "../src/web/client.ts";
import { MOTION } from "../src/web/motion.ts";
import { runWebClient } from "./web-trajectory-harness.ts";

function dashboard(reply: () => unknown, setup = "") {
    const writes: string[] = [];
    const reads: AbortSignal[] = [];
    const { document, window, navigate } = runWebClient({
        hash: "#/overview",
        script: setup + WEB_CLIENT,
        fetchImpl: async (url, init) => {
            if ((init as { method?: string })?.method === "POST") writes.push(url);
            if (url.endsWith("/diagnostics")) reads.push((init as { signal: AbortSignal }).signal);
            return {
                ok: true,
                status: 200,
                json: async () => {
                    if (url.includes("/storage/") || url.endsWith("/diagnostics")) return reply();
                    return url.endsWith("/overview") ? { overview: { sessions: 0 } } : { ok: true };
                },
            };
        },
    });
    const feedback = () => document.getElementById("toast-host").children;
    const trigger = async (id: string) => {
        const button = document.getElementById(id);
        button.click();
        await setImmediate();
        assert.equal((button as typeof button & { disabled: boolean }).disabled, false, "button should be usable again");
    };
    return { document, window, navigate, writes, reads, trigger, feedback };
}

test("backup needs a usable file and confirmed size, even after HTTP 200", async () => {
    for (const body of [
        () => { throw new SyntaxError("truncated"); },
        () => ({ ok: true, path: "backup.db" }),
        () => ({ ok: true, bytes: 0, path: "backup.db" }),
        () => ({ ok: true, bytes: 2048, path: "  " }),
    ]) {
        const h = dashboard(body);
        await h.trigger("ag-backup-btn");
        assert.deepEqual(h.writes, ["/__bili/storage/backup"]);
        assert.equal(h.feedback().length, 1);
        assert.equal(h.feedback()[0].className, "toast err");
        assert.match(h.feedback()[0].textContent, /无法确认备份结果/);
        assert.doesNotMatch(h.feedback()[0].textContent, /已备份|truncated/);
    }
    const rejected = dashboard(() => ({ ok: false, bytes: 2048, path: "backup.db" }));
    await rejected.trigger("ag-backup-btn");
    assert.equal(rejected.feedback()[0].className, "toast err");
    assert.match(rejected.feedback()[0].textContent, /备份.*未完成/);
    const ok = dashboard(() => ({ ok: true, bytes: 2048, path: "backup.db" }));
    await ok.trigger("ag-backup-btn");
    assert.match(ok.feedback()[0].textContent, /已备份.*2\.0 KB.*backup\.db/);
});

test("maintenance must not report missing counts, a rejected operation or an aborted operation as a success", async () => {
    for (const [id, body] of [
        ["ag-gc-btn", { ok: true }],
        ["ag-gc-btn", { ok: false, mode: "safe", removedSessions: 0, zeroRefDeleted: 0 }],
        ["ag-compact-btn", { ok: true, contentCompressed: 1, blocksCompressed: 0 }],
        ["ag-compact-btn", { ok: true, contentCompressed: 1, blocksCompressed: 0, bytesBefore: 30, bytesAfter: 20, aborted: true }],
    ] as const) {
        const h = dashboard(() => body);
        await h.trigger(id);
        assert.equal(h.writes.length, 1);
        assert.equal(h.feedback()[0].className, "toast err");
    }
    const ok = dashboard(() => ({ ok: true, mode: "safe", removedSessions: 0, zeroRefDeleted: 0, bytesBefore: null, bytesAfter: null }));
    await ok.trigger("ag-gc-btn");
    assert.match(ok.feedback()[0].textContent, /安全清理完成.*0 个过期会话/);
    assert.doesNotMatch(ok.feedback()[0].textContent, /0 B/);
});

test("denied clipboard and false copy fallback offer selected plain text with Escape and focus recovery", async () => {
    const text = "<sample> & demo";
    const h = dashboard(() => ({ blob: text }), "navigator.clipboard = { writeText: async () => { throw Error('denied') } };\n");
    let attempts = 0;
    let focused = false;
    let selected: string | undefined;
    const make = h.document.createElement;
    h.document.createElement = name => {
        const el = make(name);
        el.select = () => { selected = el.id; };
        return el;
    };
    const button = h.document.getElementById("ag-diag-copy-btn");
    Object.assign(button, { focus() { focused = true; } });
    h.document.execCommand = () => { attempts++; return false; };
    await h.trigger("ag-diag-copy-btn");
    assert.equal(attempts, 1);
    assert.equal(h.feedback().some(node => node.className === "toast ok"), false);
    assert.equal(h.document.body.children.some(node => node.className === "copied-hint"), false);
    const panel = h.document.body.children.find(node => node.id === "copy-manual");
    assert.ok(panel);
    const field = panel.children.find(node => node.id === "copy-manual-text");
    assert.ok(field);
    assert.equal(field.value, text);
    assert.equal(selected, "copy-manual-text");
    focused = false;
    panel.dispatch("keydown", { key: "Escape" });
    assert.equal(focused, true);
    assert.equal(field.value, "");
    assert.equal(h.document.body.children.length, 0);
});

test("manual copy removes the plaintext on navigation and a late report cannot reopen it", async () => {
    let release!: (value: { blob: string }) => void;
    const pending = new Promise<{ blob: string }>(resolve => { release = resolve; });
    let reads = 0;
    const h = dashboard(() => ++reads === 1 ? { blob: "visible only here" } : pending);
    let attempts = 0;
    h.document.execCommand = () => { attempts++; return false; };
    await h.trigger("ag-diag-copy-btn");
    const field = h.document.body.children.find(node => node.id === "copy-manual")?.children.find(node => node.id === "copy-manual-text");
    assert.equal(field?.value, "visible only here");
    h.navigate("#/connect");
    assert.equal(field?.value, "");
    assert.equal(h.document.body.children.length, 0);
    h.navigate("#/overview");
    h.document.getElementById("ag-diag-copy-btn").click();
    await setImmediate();
    assert.equal(reads, 2);
    h.navigate("#/connect");
    release({ blob: "late" });
    await setImmediate();
    assert.equal(h.reads[1].aborted, true, "leave should cancel a pending report read");
    assert.equal(attempts, 1, "late read must not write to the clipboard");
    assert.equal(h.document.body.children.length, 0);
});

test("leaving the page releases a pending clipboard prompt without a second write", async () => {
    const h = dashboard(() => ({ blob: "pending" }), "navigator.clipboard = { writeText: () => new Promise(resolve => { window.finish = resolve }) };\n");
    let attempts = 0;
    h.document.execCommand = () => { attempts++; return false; };
    const button = h.document.getElementById("ag-diag-copy-btn");
    button.click();
    await setImmediate();
    const finish = h.window.finish as () => void;
    assert.equal(typeof finish, "function");
    const busy = () => (button as typeof button & { disabled: boolean }).disabled;
    assert.equal(busy(), true);
    h.navigate("#/connect");
    await setImmediate();
    try {
        assert.equal(busy(), false);
    } finally {
        finish();
    }
    await setImmediate();
    assert.equal(attempts, 0);
    assert.equal(h.document.body.children.length, 0);
});

test("repeat copy reverses the same exiting hint and renews its lifetime without animation events", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = dashboard(() => ({ blob: "demo" }));
    await h.trigger("ag-diag-copy-btn");
    const hints = h.document.body.children;
    const tip = hints[0];
    assert.equal(tip.className, "copied-hint");
    const classes = new Set<string>();
    tip.classList.add = name => classes.add(name);
    tip.classList.remove = name => classes.delete(name);
    t.mock.timers.tick(MOTION.copy - MOTION.exit);
    assert.ok(classes.has("leaving"));
    await h.trigger("ag-diag-copy-btn");
    assert.equal(hints.length, 1);
    assert.equal(hints[0], tip, "the active hint must not restart from a new node");
    assert.ok(!classes.has("leaving"));
    t.mock.timers.tick(MOTION.copy - 1);
    assert.equal(hints[0], tip, "an earlier deadline must not remove the renewed hint");
    t.mock.timers.tick(1);
    assert.equal(hints.length, 0);
});

test("expiring feedback cannot cancel a newer clipboard prompt or reopen it after timeout", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = dashboard(() => ({ blob: "pending" }), `
        let writes = 0;
        navigator.clipboard = { writeText: async () => {
            if (++writes > 1) await new Promise(resolve => { window.finish = resolve });
        } };
    `);
    let fallbacks = 0;
    h.document.execCommand = () => { fallbacks++; return true; };
    await h.trigger("ag-diag-copy-btn");
    const button = h.document.getElementById("ag-diag-copy-btn");
    let focused = false;
    Object.assign(button, { focus() { focused = true; } });
    button.click();
    await setImmediate();
    t.mock.timers.tick(MOTION.copy);
    await setImmediate();
    assert.equal(h.document.body.children.length, 0);
    const busy = () => (button as typeof button & { disabled: boolean }).disabled;
    assert.equal(busy(), true);
    t.mock.timers.tick(10_000 - MOTION.copy);
    await setImmediate();
    assert.equal(busy(), false);
    const panel = h.document.body.children[0];
    assert.equal(panel.id, "copy-manual");
    panel.dispatch("keydown", { key: "Escape" });
    assert.equal(focused, true);
    (h.window.finish as () => void)();
    await setImmediate();
    assert.equal(fallbacks, 0);
    assert.equal(h.document.body.children.length, 0);
});

test("a failed repeat or navigation clears the previous success immediately", async () => {
    let blob = "report";
    const h = dashboard(() => ({ blob }));
    await h.trigger("ag-diag-copy-btn");
    assert.equal(h.document.body.children[0].className, "copied-hint");
    blob = "";
    await h.trigger("ag-diag-copy-btn");
    assert.equal(h.document.body.children.length, 0);
    assert.equal(h.feedback().at(-1)?.className, "toast err");
    blob = "next";
    await h.trigger("ag-diag-copy-btn");
    assert.equal(h.document.body.children[0].className, "copied-hint");
    h.navigate("#/connect");
    assert.equal(h.document.body.children.length, 0);
});

test("successful native and fallback copies give feedback without leaving a textarea", async () => {
    for (const native of [false, true]) {
        const h = dashboard(() => ({ blob: "demo" }), native ? "navigator.clipboard = { writeText: async text => { window.copied = text } };\n" : "");
        let fallbacks = 0;
        h.document.execCommand = () => { fallbacks++; return true; };
        await h.trigger("ag-diag-copy-btn");
        assert.equal(fallbacks, native ? 0 : 1);
        if (native) assert.equal(h.window.copied, "demo");
        assert.equal(h.document.body.children.length, 1, "one anchored success hint");
        assert.equal(h.feedback().length, 0, "diagnostic copy must not duplicate feedback with a toast");
        assert.equal(h.document.body.children.some(node => node.className === "copied-hint"), true);
        assert.equal(h.document.body.children.some(node => node.tagName === "TEXTAREA" || node.id === "copy-manual"), false);
    }
});
