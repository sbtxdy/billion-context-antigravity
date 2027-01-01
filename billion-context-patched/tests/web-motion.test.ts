import assert from "node:assert/strict";
import { test } from "node:test";
import { runWebClient, type El } from "./web-trajectory-harness.ts";
import { WEB_STYLES } from "../src/web/styles.ts";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("changing the log query invalidates both visible results and a pending poll before debounce", async () => {
    let finish!: (response: Response) => void;
    let hits = 0;
    const app = runWebClient({
        hash: "#/logs",
        fetchImpl: async url => {
            if (!url.includes("/logs?")) return Response.json({});
            if (++hits === 2) return new Promise<Response>(resolve => { finish = resolve; });
            return Response.json({ total: 1, lines: ["first"] });
        },
    });
    await flush();
    const body = app.document.getElementById("log-body");
    const input = app.document.getElementById("log-search");
    assert.equal(body.textContent, "first");
    const poll = app.poll();
    await flush();
    input.value = "next";
    input.dispatch("input");
    finish(Response.json({ total: 1, lines: ["late"] }));
    await poll;
    assert.equal(hits, 2, "typed query is still debouncing");
    assert.doesNotMatch(body.textContent, /first|late/);
    assert.doesNotMatch(app.document.getElementById("log-count").textContent, /1/);
    app.navigate("#/connect");
    await new Promise(resolve => setTimeout(resolve, 450));
    assert.equal(hits, 2, "leaving logs cancels the scheduled search");
});

for (const late of ["ok", "error", "leave"] as const) {
    test("block content belongs to the latest choice in this card: " + late, async () => {
        let finish!: (response: Response) => void;
        const app = runWebClient({
            hash: "#/session/item",
            fetchImpl: async url => {
                if (url.endsWith("/detail")) return Response.json({ id: "item", protocol: "google", ledger: { lines: [] } });
                if (url.endsWith("&view=one")) return new Promise<Response>(resolve => { finish = resolve; });
                if (url.endsWith("&view=full")) return Response.json({ text: "new full view", count: 4, totalBytes: 20 });
                return Response.json({});
            },
        });
        const el = (name: string) => {
            const node = app.document.createElement(name);
            const attrs = new Map<string, string>();
            node.getAttribute = key => attrs.get(key) ?? null;
            node.setAttribute = (key, value) => { attrs.set(key, value); };
            return node;
        };
        const box = el("div");
        box.hidden = true;
        const card = el("details");
        Object.assign(card, { querySelector: (s: string) => s.includes(".blk-content") ? box : null });
        const control = (view: string) => {
            const btn = el("button");
            btn.setAttribute("data-bid", "b1");
            btn.setAttribute("data-view", view);
            return Object.assign(btn, { closest: (s: string) => s === ".block-item" ? card : null }) as El;
        };
        const one = control("one"), full = control("full");
        app.document.querySelectorAll = sel => sel === ".blk-content-btn" ? [one, full] : [];
        await flush();
        one.click();
        await flush();
        assert.equal(box.getAttribute("data-state"), "loading");
        if (late === "leave") app.navigate("#/connect");
        else {
            full.click();
            await flush();
            assert.match(box.innerHTML, /new full view/);
        }
        finish(late === "error" ? Response.json({ error: "old failure" }, { status: 503 }) :
            Response.json({ text: "obsolete", count: 1, totalBytes: 8 }));
        await flush();
        assert.doesNotMatch(box.innerHTML, /obsolete|old failure/);
        if (late === "leave") assert.ok(box.hidden);
        else {
            assert.equal(box.getAttribute("data-view"), "full");
            assert.equal(box.getAttribute("data-state"), "ok");
            assert.match(box.innerHTML, /new full view/);
            full.click();
            assert.ok(box.hidden, "a second click collapses the active choice");
        }
    });
}

test("motion is opt-in for movement and leaves the original target boxes intact", () => {
    assert.doesNotMatch(WEB_STYLES, /transition:\s*(?:width|height|all)\b/);
    assert.match(WEB_STYLES, /\.toast-host\s*\{[^}]*pointer-events:\s*none/);
    assert.match(WEB_STYLES, /\.copied-hint\s*\{[^}]*background:\s*var\(--surface\)/);
    assert.match(WEB_STYLES, /@media \(prefers-reduced-motion: no-preference\)/);
    const reduced = WEB_STYLES.slice(WEB_STYLES.indexOf("@media (prefers-reduced-motion: reduce)"));
    assert.match(reduced, /\.toast, \.copied-hint, \.qtip, #copy-manual\s*\{\s*transition: none;/);
});
