import assert from "node:assert/strict";
import { test } from "node:test";
import { runWebClient, waitFor } from "./web-trajectory-harness.ts";

const api = "/__bili/";
const page = (n = 1) => Response.json({
    sessions: [{ id: "item-" + n, title: "entry " + n }],
    total: 51, page: n, unfilteredTotal: 51,
});
const detail = (id: string) => Response.json({
    id, title: "detail " + id, protocol: "google", ledger: { lines: [], folds: [], totals: {} },
    conflicts: [{ at: Date.now(), kind: "demo", detail: "test" }],
});
const down = () => Response.json({ error: "test outage" }, { status: 503 });
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a slow second page takes precedence over polling and is restored on return", async () => {
    const requests: string[] = [];
    let finish!: (r: Response) => void;
    const slow = new Promise<Response>((resolve) => { finish = resolve; });
    const app = runWebClient({
        hash: "#/sessions",
        fetchImpl: async url => {
            if (url.endsWith("/detail")) return detail("item-2");
            if (!url.includes("/sessions?")) return Response.json({});
            requests.push(url);
            return url.includes("page=2&") ? slow : page();
        },
    });
    await flush();
    app.els.get("ses-next")!.click();
    await app.poll();
    finish(page(2));
    await flush();
    assert.equal(requests.length, 2, "poll must not replace a pending explicit request");
    assert.equal(app.els.get("ses-page-label")?.textContent, "第 2 / 2 页");
    app.navigate("#/session/item-2");
    await flush();
    app.navigate("#/sessions");
    await flush();
    assert.match(requests.at(-1)!, /page=2&/);
    assert.equal(app.els.get("ses-page-label")?.textContent, "第 2 / 2 页");
});

test("return restores the previous row after the hidden back link loses focus, unless the user already moved on", async () => {
    const app = runWebClient({
        hash: "#/sessions",
        fetchImpl: async url => url.endsWith("/detail") ? detail("item-1") : page(),
    });
    await flush();
    const doc = Object.assign(app.document, { activeElement: app.document.body });
    const link = Object.assign(doc.createElement("a"), {
        getAttribute: (key: string) => key === "href" ? "#/session/item-1" : null,
        focus: () => { doc.activeElement = link; },
    });
    const table = doc.getElementById("sessions-body");
    table.querySelectorAll = sel => sel === "a.slink" ? [link] : [];
    app.window.scrollTo = (_x: number, y: number) => { app.window.scrollY = y; };
    for (const moved of [false, true]) {
        app.window.scrollY = 1280;
        app.navigate("#/session/item-1");
        await flush();
        app.window.scrollY = 0;
        doc.activeElement = doc.createElement("a");
        app.navigate("#/sessions");
        // Edge blurs the hidden back link after hashchange, before fetch resolves.
        const search = doc.getElementById("ses-search");
        doc.activeElement = moved ? search : doc.body;
        await flush();
        assert.equal(doc.activeElement, moved ? search : link);
        assert.equal(app.window.scrollY, moved ? 0 : 1280);
    }
});

test("failed filtering never presents an old result as current and retry distinguishes no match from first use", async () => {
    let failed = true;
    const app = runWebClient({
        hash: "#/sessions",
        fetchImpl: async url => {
            if (url.includes("q=missing")) return failed ? down() : Response.json({ total: 0, sessions: [], unfilteredTotal: 51 });
            return url.includes("/sessions?") ? page() : Response.json({});
        },
    });
    await flush();
    const input = app.els.get("ses-search")!;
    input.value = "missing";
    input.dispatch("input");
    await waitFor(() => app.els.get("ses-retry")?.hidden === false && app.els.get("ses-feedback")?.hidden === false, 1200);
    await app.poll();
    assert.equal(app.els.get("ses-results")?.hidden, true);
    assert.match(app.els.get("ses-feedback")!.textContent, /失败/);
    assert.equal(input.value, "missing");
    failed = false;
    app.els.get("ses-retry")!.click();
    await flush();
    assert.match(app.els.get("sessions-body")!.innerHTML, /没有匹配/);
    assert.doesNotMatch(app.els.get("sessions-body")!.innerHTML, /还没有会话/);
    assert.equal(app.els.get("ses-results")?.hidden, false);
    assert.equal(app.els.get("ses-count")?.textContent, "0 / 51 个会话");
    app.els.get("ses-reset-filters")!.click();
    await flush();
    assert.equal(input.value, "");
    assert.equal(app.els.get("ses-count")?.textContent, "51 个会话");
});

test("poll outage displays a persistent visible banner and a manual retry refreshes the sample", async () => {
    let count = 1;
    const app = runWebClient({
        hash: "#/overview",
        fetchImpl: async url => url.endsWith("/overview")
            ? count ? Response.json({ overview: { sessions: count } }) : down()
            : Response.json({ ok: true }),
    });
    await flush();
    count = 0;
    await app.poll();
    const banner = app.els.get("bili-data-error")!;
    assert.equal(banner.hidden, false);
    assert.match(banner.className, /\bshow\b/);
    assert.equal(app.els.get("st-sessions")?.textContent, "1");
    assert.match(app.els.get("bili-error-text")!.textContent, /上次更新/);
    count = 2;
    app.els.get("bili-retry")!.click();
    await flush();
    assert.equal(app.els.get("st-sessions")?.textContent, "2");
    assert.equal(banner.hidden, true);
});

test("detail failure retains navigation and can be retried without leaving the page", async () => {
    let count = 0;
    const app = runWebClient({
        hash: "#/sessions/a",
        fetchImpl: async () => ++count === 1 ? down() : detail("a"),
    });
    await flush();
    const host = app.els.get("session-detail-view")!;
    assert.match(host.innerHTML, /href="#\/sessions"/);
    assert.match(host.innerHTML, /detail-retry/);
    assert.doesNotMatch(host.innerHTML, /test outage/);
    app.els.get("detail-retry")!.click();
    await flush();
    assert.match(host.innerHTML, /detail a/);
    assert.equal(count, 2);
});

test("switching session cancels the previous read without overwriting the new detail", async () => {
    let signal: AbortSignal | undefined;
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    const app = runWebClient({
        hash: "#/session/slow",
        fetchImpl: async (url, init) => {
            if (url.includes("/slow/")) {
                signal = (init as RequestInit).signal ?? undefined;
                return pending;
            }
            return detail("fast");
        },
    });
    app.navigate("#/session/fast");
    await flush();
    finish(detail("slow"));
    await flush();
    assert.equal(signal?.aborted, true);
    assert.match(app.els.get("session-detail-view")!.innerHTML, /detail fast/);
});

test("a late conflict clear cannot reopen A over B or redirect B's report", async () => {
    const calls: string[] = [];
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { finish = resolve; });
    let confirmed = false;
    const app = runWebClient({
        hash: "#/session/A",
        confirm: () => confirmed,
        fetchImpl: async url => {
            calls.push(url);
            if (url.startsWith(api + "conflicts/clear")) return pending;
            if (url.startsWith(api + "session-report")) return down();
            return detail(url.includes("/A/") ? "A" : "B");
        },
    });
    await flush();
    const clear = app.els.get("session-conflicts-clear")!;
    clear.click();
    const requestsAfterCancel = calls.length;
    confirmed = true;
    clear.click();
    app.navigate("#/session/B");
    await flush();
    finish(Response.json({ ok: true, cleared: { events: 1, sessions: 1 } }));
    await flush();
    assert.equal(requestsAfterCancel, 1, "cancelled clear must not write");
    assert.equal(calls.filter(u => u.endsWith("/clear?session=A")).length, 1);
    assert.equal(calls.filter(u => u.endsWith("/A/detail")).length, 1);
    assert.match(app.els.get("session-detail-view")!.innerHTML, /detail B/);
    app.els.get("sessrpt-md")!.click();
    await flush();
    const reports = calls.filter(u => u.includes("session-report"));
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /session=B&mask=on/);
});
