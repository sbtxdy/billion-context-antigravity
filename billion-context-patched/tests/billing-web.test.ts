import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import vm from "node:vm";

process.env.NODE_ENV = "test";
process.env.BILI_PERSIST_ZSTD = "0";
// Hermetic config + legacy storage baseline (same discipline as
// tests/issue3199-overview-cold-scan.test.ts): a developer machine's real
// billion-context.json and unified store must not leak into these rows.
const billingWebConfigDir = mkdtempSync(path.join(tmpdir(), "bili-billing-web-"));
const billingWebStateDir = mkdtempSync(path.join(tmpdir(), "bili-billing-web-state-"));
const billingWebSessionsDir = mkdtempSync(path.join(tmpdir(), "bili-billing-web-sessions-"));
process.env.BILI_CONFIG_FILE = path.join(billingWebConfigDir, "no-config.json");
process.env.BILI_STORAGE_UNIFIED = "legacy";
process.env.XDG_STATE_HOME = billingWebStateDir;
// Isolate the disk index from the real machine corpus (same discipline as
// tests/issue3199-overview-cold-scan.test.ts): buildOverview walks the
// sessions dir when no index row exists, and this suite asserts exact USD
// totals — a real session with priced folds would break them.
process.env.BILI_SESSIONS_DIR = billingWebSessionsDir;

import { handleConfigPut, handlePricingGet } from "../src/web/api.js";
import { buildOverview, buildSessionList, _resetDiskCacheForTest, _diskScanStatsForTest } from "../src/web/sessions-data.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetSessionsForTest, getSession } from "../src/session.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { loadOptions, parseBiliConfig } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import { resolveBillingPrice, setBillingOverrides } from "../src/billing.ts";
import { setLogCapture } from "../src/logger.ts";
import { renderPage } from "../src/web/page.ts";
import { rmrf } from "./tmp-rm.ts";
process.once("exit", () => {
    rmrf(billingWebConfigDir);
    rmrf(billingWebStateDir);
    rmrf(billingWebSessionsDir);
});

function resetState(): void {
    setRegistryForTest({}, { "somehost/claude-bill": { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } });
    setBillingOverrides(undefined);
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetDiskCacheForTest();
}

function seedSession(id: string, model: string | undefined): void {
    const s = getSession(id, { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
    if (model) s.metadata.lastModel = model;
    s.stats.requests = 2; // survive isEmptyStub (requests<=1 && no ctx/blocks/ledger gets hidden)
}

/** Display-precision rounding the panel applies at the summary boundary. */
const r4 = (x: number): number => Math.round(x * 1e4) / 1e4;

for (const mode of ["legacy", "shadow"] as const) {
    test(`cached ${mode} disk summaries follow current billing prices`, async (t) => {
        resetState();
        const previousDir = process.env.BILI_SESSIONS_DIR;
        const previousMode = process.env.BILI_STORAGE_UNIFIED;
        const dir = mkdtempSync(path.join(tmpdir(), "bili-disk-prices-"));
        process.env.BILI_SESSIONS_DIR = dir;
        process.env.BILI_STORAGE_UNIFIED = mode;
        _resetDiskCacheForTest();
        t.after(() => {
            _resetSessionsForTest();
            _resetDiskCacheForTest();
            process.env.BILI_SESSIONS_DIR = previousDir;
            process.env.BILI_STORAGE_UNIFIED = previousMode;
            setBillingOverrides(undefined);
            rmrf(dir);
        });
        const store = new SessionStore({ dir, enabled: true, debounceMs: 0 });
        if (mode === "shadow") assert.ok(store.replicasAvailable(), "exercise real shadow rows");
        _setStoreForTest(store);
        const decodedFiles = new Map<string, string>();
        const readRawFile = store.readRawFile.bind(store);
        let editPriceDuringRead = false;
        t.mock.method(store, "readRawFile", async (file: string) => {
            const raw = await readRawFile(file);
            const record = raw as { id: string };
            decodedFiles.set(file, record.id);
            if (editPriceDuringRead) {
                editPriceDuringRead = false;
                setBillingOverrides({ "claude-bill": { input: 6, output: 20, cacheRead: 0.5, cacheWrite: 7 } });
            }
            return raw;
        });
        for (const id of ["disk-estimated", "disk-stamped", "disk-unrelated"]) {
            const s = getSession(id, { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
            s.metadata.lastModel = id === "disk-unrelated" ? "unrelated-unpriced" : "claude-bill";
            s.stats.requests = 2;
            s.stats.inputTokens = 1_000_000;
            s.stats.cachedTokens = 500_000;
            s.stats.outputTokens = 10_000;
            s.metadata.cacheLedger = { folds: [{ S: 50000, sigma: 5000, T: 3000, requestsAfter: 10 }] };
            if (id === "disk-stamped") s.stats.costUsd = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
            await store.writeNow(s);
        }
        _resetSessionsForTest();
        const first = await buildSessionList();
        assert.equal(first.length, 3);
        assert.ok(first.every((row) => !row.live));
        assert.equal(r4(first.find((row) => row.id === "disk-estimated")!.costUsd!.total), 1.8);
        const decoded = _diskScanStatsForTest().decodedTotal;
        await buildSessionList();
        assert.equal(_diskScanStatsForTest().decodedTotal, decoded, "unchanged prices keep the warm index");

        setBillingOverrides({ "claude-bill": { input: 6, output: 20, cacheRead: 0.5, cacheWrite: 7 } });
        const updated = await buildSessionList();
        const estimated = updated.find((row) => row.id === "disk-estimated")!;
        assert.equal(r4(estimated.costUsd!.total), 3.45, "price edit reaches unchanged disk files");
        assert.equal(updated.find((row) => row.id === "disk-stamped")!.costUsd!.total, 10, "stamped spend stays exact");
        assert.deepEqual(estimated.rates, { w: 7, r: 0.5, q: 20 });
        assert.ok(Math.abs(estimated.savedUsd! - 0.1305) < 1e-12);
        assert.equal(estimated.payback!.spentUsd, 0.0945);
        assert.equal(estimated.payback!.normalOutputUsd, 0.1);
        const overview = await buildOverview();
        assert.equal(r4(overview.costUsdTotal), 13.45);
        assert.deepEqual(overview.moneyRates, { w: 7, r: 0.5, q: 20 });

        const repricedDecodes = _diskScanStatsForTest().decodedTotal;
        if (mode === "legacy") assert.equal(repricedDecodes, decoded + 2, "only the two affected models are decoded again");
        setBillingOverrides({ "claude-bill": { input: 6, output: 20, cacheRead: 0.5, cacheWrite: 7 } });
        await buildSessionList();
        assert.equal(_diskScanStatsForTest().decodedTotal, repricedDecodes, "equal replacement prices retain the cache");
        if (mode === "shadow") assert.equal(repricedDecodes, 0, "fresh SQL rows avoid envelope decoding even after repricing");

        setBillingOverrides(undefined);
        setRegistryForTest({}, {});
        const unpriced = (await buildSessionList()).find((row) => row.id === "disk-estimated")!;
        assert.equal(unpriced.costUsd, undefined, "removed prices do not leave cached dollars");
        assert.equal(unpriced.rates, undefined);
        setRegistryForTest({}, { "somehost/claude-bill": { input: 8, output: 20, cache_read: 0.5 } });
        const registry = (await buildSessionList()).find((row) => row.id === "disk-estimated")!;
        assert.equal(r4(registry.costUsd!.total), 4.45, "registry reload can price a previously unpriced disk row");
        if (mode === "legacy") {
            // Leave the first priced file cached, then change prices while the
            // second is being decoded. Its new summary must not inherit an old
            // price key memoized before the asynchronous read.
            const pricedFiles = [...decodedFiles].filter(([, id]) => id !== "disk-unrelated");
            assert.equal(pricedFiles.length, 2);
            const target = pricedFiles[1][0];
            const st = statSync(target);
            utimesSync(target, st.atime, new Date(st.mtimeMs + 1000));
            editPriceDuringRead = true;
            await buildSessionList();
            assert.equal(editPriceDuringRead, false, "the changed file was actually decoded");
            setBillingOverrides(undefined);
            const reverted = await buildSessionList();
            for (const row of reverted.filter((item) => item.id !== "disk-unrelated")) {
                assert.deepEqual(row.rates, { w: 8, r: 0.5, q: 20 }, "a price rollback cannot retain a mislabelled summary");
            }
        }
    });
}

async function getPricing(): Promise<{ status: number; payload: Record<string, unknown> }> {
    let status = 0;
    let payloadText = "";
    const res = {
        writeHead(s: number) { status = s; return this; },
        end(b?: string | Buffer) { payloadText = typeof b === "string" ? b : String(b ?? ""); },
    };
    await handlePricingGet(res as unknown as ServerResponse);
    return { status, payload: JSON.parse(payloadText) as Record<string, unknown> };
}

async function putConfig(body: unknown): Promise<{ status: number; payload: Record<string, unknown> }> {
    const req = new Readable({ read() {} });
    req.push(Buffer.from(JSON.stringify(body)));
    req.push(null);
    let status = 0;
    let payloadText = "";
    const res = {
        writeHead(s: number) { status = s; return this; },
        end(b?: string | Buffer) { payloadText = typeof b === "string" ? b : String(b ?? ""); },
    };
    await handleConfigPut(req as unknown as IncomingMessage, res as unknown as ServerResponse, () => loadOptions(), 8787);
    return { status, payload: JSON.parse(payloadText) as Record<string, unknown> };
}

function withRawConfig(t: test.TestContext, rawText: string): string {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-billing-web-cfg-"));
    const p = path.join(dir, "billion-context.json");
    writeFileSync(p, rawText, "utf8");
    const prev = process.env.BILI_CONFIG_FILE;
    process.env.BILI_CONFIG_FILE = p;
    t.after(() => {
        process.env.BILI_CONFIG_FILE = prev ?? "";
        rmrf(dir);
    });
    return p;
}

test("#4899 pricing GET: lists session models with resolved prices, marks overrides, keeps orphan override keys editable", async () => {
    resetState();
    seedSession("web-bill-1", "claude-bill");
    seedSession("web-bill-2", "claude-unknown");
    setBillingOverrides({ "anthropic/gone-model": { input: 9 } });

    const { status, payload } = await getPricing();
    assert.equal(status, 200);
    const models = payload.models as Array<Record<string, unknown>>;
    const byModel = new Map(models.map((m) => [String(m.model), m]));

    const known = byModel.get("claude-bill");
    assert.ok(known, "session model listed");
    assert.equal((known!.price as Record<string, unknown>).input, 3, "registry row resolved (cross-host suffix scan)");
    assert.equal(known!.override, undefined, "no override for this model");
    assert.equal(known!.host, "api.somehost.com", "origin host carried for host-aware matching");

    const unknown = byModel.get("claude-unknown");
    assert.ok(unknown, "unpriced session model listed");
    assert.equal(unknown!.price, null, "no price anywhere: null, the UI shows tokens only");

    const orphan = byModel.get("anthropic/gone-model");
    assert.ok(orphan, "override key with no recent session stays listed/editable");
    assert.ok((orphan!.override as Record<string, unknown>).input === 9, "its override entry is exposed");
    assert.notEqual((payload.overrides as Record<string, unknown>)["anthropic/gone-model"], undefined, "raw override table echoed");
});

test("#4899 pricing PUT: writes billing.prices, hot-applies overrides, empty map deletes the block", async (t) => {
    resetState();
    withRawConfig(t, "{\n  \"upstreamProxy\": \"http://127.0.0.1:9999\",\n}\n");

    const put = await putConfig({ billing: { prices: { "anthropic/claude-bill": { input: 6, output: 30, cacheRead: 0.6 } } } });
    assert.equal(put.status, 200, `save accepted (${JSON.stringify(put.payload)})`);
    const saved = parseBiliConfig(readFileSync(process.env.BILI_CONFIG_FILE!, "utf8")) as Record<string, unknown>;
    assert.deepEqual(
        saved.billing,
        { prices: { "anthropic/claude-bill": { input: 6, output: 30, cacheRead: 0.6 } } },
        "block persisted into the config file, other keys preserved",
    );
    // onChanged → loadOptions → setBillingOverrides: hot-applied without restart.
    const resolved = resolveBillingPrice("claude-bill");
    assert.ok(resolved);
    assert.equal(resolved.source, "config");
    assert.equal(resolved.input, 6, "override outranks the registry row");
    assert.equal(resolved.cacheWrite, 6, "missing cacheWrite falls back to the override's input rate");

    // Saving an empty prices map deletes the block (registry defaults take over).
    const put2 = await putConfig({ billing: { prices: {} } });
    assert.equal(put2.status, 200);
    const saved2 = parseBiliConfig(readFileSync(process.env.BILI_CONFIG_FILE!, "utf8")) as Record<string, unknown>;
    assert.equal(saved2.billing, undefined, "empty prices map removes the block");
    assert.equal(resolveBillingPrice("claude-bill")?.source, "registry", "registry row back in charge");
});

test("#4899 pricing PUT: invalid shapes are rejected loudly (400), never silently dropped", async (t) => {
    resetState();
    withRawConfig(t, "{}\n");
    const bad = await putConfig({ billing: { prices: { m: { input: -1 } } } });
    assert.equal(bad.status, 400);
    const bad2 = await putConfig({ billing: { prices: { m: { input: 3, typo: 1 } } } });
    assert.equal(bad2.status, 400);
    const bad3 = await putConfig({ billing: { prices: "x" } });
    assert.equal(bad3.status, 400);
    const saved = JSON.parse(readFileSync(process.env.BILI_CONFIG_FILE!, "utf8")) as Record<string, unknown>;
    assert.equal(saved.billing, undefined, "nothing written on rejection");
});

test("#4899 pricing PUT: a broken config file still blocks every structured save (409 guard intact)", async (t) => {
    resetState();
    withRawConfig(t, "{ not json\n");
    const put = await putConfig({ billing: { prices: { m: { input: 1 } } } });
    assert.equal(put.status, 409, "guard fires before any merge, #3572 discipline preserved");
});

test("null billing prices: config load warns, clears stale overrides, and preserves the file", (t) => {
    resetState();
    const raw = JSON.stringify({ port: 9876, billing: { prices: null } });
    const file = withRawConfig(t, raw);
    setBillingOverrides({ "claude-bill": { input: 9 } });
    const warnings: string[] = [];
    setLogCapture((level, message) => { if (level === "warn") warnings.push(message); });
    t.after(() => setLogCapture(null));

    const options = loadOptions({});
    assert.equal(options.port, 9876, "other config remains available");
    assert.ok(warnings.some((message) => message.includes('ignoring invalid "billing" block')));
    assert.equal(resolveBillingPrice("claude-bill")?.source, "registry", "invalid block cannot retain stale overrides");
    assert.equal(readFileSync(file, "utf8"), raw, "load never rewrites invalid user configuration");
});

test("null billing prices: structured and whole-file saves reject without mutation", async (t) => {
    resetState();
    const raw = JSON.stringify({ billing: { prices: { "claude-bill": { input: 9 } } } });
    const file = withRawConfig(t, raw);
    loadOptions({});

    for (const body of [
        { billing: { prices: null } },
        { file: JSON.stringify({ billing: { prices: null } }) },
    ]) {
        const result = await putConfig(body);
        assert.equal(result.status, 400);
        assert.match(String(result.payload.error), /invalid billing settings/);
        assert.equal(readFileSync(file, "utf8"), raw, "rejection preserves the complete config file");
        assert.equal(resolveBillingPrice("claude-bill")?.input, 9, "rejection preserves active overrides");
    }
});

test("#7263 unknown billing root field: load warns without rewriting config", (t) => {
    resetState();
    const raw = JSON.stringify({ port: 9876, billing: { prices: { "claude-bill": { input: 6 } }, cacheRead: 0.3 } });
    const file = withRawConfig(t, raw);
    setBillingOverrides({ "claude-bill": { input: 9 } });
    const warnings: string[] = [];
    setLogCapture((level, message) => { if (level === "warn") warnings.push(message); });
    t.after(() => setLogCapture(null));

    const options = loadOptions({});
    assert.equal(options.port, 9876, "other config remains available");
    assert.ok(warnings.some((message) => message.includes('ignoring invalid "billing" block')));
    assert.equal(resolveBillingPrice("claude-bill")?.source, "registry", "invalid block cannot apply or retain overrides");
    assert.equal(readFileSync(file, "utf8"), raw, "load preserves the complete invalid config file");
});

test("#7263 unknown billing root field: both save paths preserve config and active prices", async (t) => {
    resetState();
    const raw = JSON.stringify({ billing: { prices: { "claude-bill": { input: 9 } } } });
    const file = withRawConfig(t, raw);
    loadOptions({});

    for (const prices of [{}, { "claude-bill": { input: 6 } }]) {
        const billing = { prices, cacheRead: 0.3 };
        for (const body of [{ billing }, { file: JSON.stringify({ billing }) }]) {
            const result = await putConfig(body);
            assert.equal(result.status, 400);
            assert.match(String(result.payload.error), /invalid billing settings/);
            assert.equal(readFileSync(file, "utf8"), raw, "rejection preserves the complete config file");
            assert.equal(resolveBillingPrice("claude-bill")?.input, 9, "rejection preserves active overrides");
        }
    }
});

test("#4899 web summaries: sessions carry costUsd/savedUsd/model; overview totals aggregate USD", async () => {
    resetState();
    const priced = getSession("web-money-1", { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
    priced.metadata.lastModel = "claude-bill";
    priced.stats.requests = 2;
    // The stamp site writes the absolute-flag alongside $/Mtok profiles; the
    // fixture simulates a post-fix registry/user-anchored stamp.
    priced.metadata.cachePriceProfile = { w: 3.75, r: 0.3, q: 15 };
    priced.metadata.cachePriceProfileAbs = true;
    priced.metadata.cacheLedger = { folds: [{ S: 50000, sigma: 5000, T: 3000, requestsAfter: 10 }] };
    priced.stats.costUsd = { input: 0.003, cacheRead: 0.00012, cacheWrite: 0.000375, output: 0.03 };
    const unpriced = getSession("web-money-2", { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
    unpriced.metadata.lastModel = "claude-unknown";
    unpriced.stats.requests = 2;
    unpriced.metadata.cacheLedger = { folds: [{ S: 90000, sigma: 9000, T: 9000, requestsAfter: 50 }] };
    // #4899 follow-up regression pin: a dimensionless user-ratio profile with
    // NO absolute flag and no stamped billing price (unanchored or legacy
    // pre-flag stamp) must NOT be billed as $/Mtok — savedUsd stays undefined,
    // tokens only.
    const ratioOnly = getSession("web-money-4", { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
    ratioOnly.metadata.lastModel = "claude-ratio";
    ratioOnly.stats.requests = 2;
    ratioOnly.metadata.cachePriceProfile = { w: 1, r: 0.1, q: 4 };
    ratioOnly.metadata.cacheLedger = { folds: [{ S: 50000, sigma: 5000, T: 3000, requestsAfter: 10 }] };
    // Same ratio WITH a stamped billing price and NO live table entry for this
    // model: falls back to anchoring at read time (ratio × input rate) — real
    // dollars without touching the stamped profile values any existing consumer
    // reads.
    const anchored = getSession("web-money-5", { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
    anchored.metadata.lastModel = "claude-anchored";
    anchored.stats.requests = 2;
    anchored.metadata.cachePriceProfile = { w: 1, r: 0.1, q: 4 };
    anchored.metadata.billingPrice = { input: 3, output: 12, cacheRead: 0.3, cacheWrite: 3.75, source: "registry" };
    anchored.metadata.cacheLedger = { folds: [{ S: 50000, sigma: 5000, T: 3000, requestsAfter: 10 }] };

    const list = await buildSessionList();
    const row1 = list.find((s) => s.id === "web-money-1");
    assert.ok(row1);
    assert.equal(row1!.model, "claude-bill", "model id surfaced for the pricing editor");
    assert.ok(Math.abs(row1!.costUsd!.total - (0.003 + 0.00012 + 0.000375 + 0.03)) < 1e-12, "spend total sums the ledger");
    // #4899 follow-up (live pricing): the panel prices folds at the CURRENT
    // price table — live registry tiers {input:3, cacheRead:0.3,
    // cacheWrite:3.75, output:15} override the stamped {w:3.75,…} profile.
    // Saved mirrors the kernel fold formula: (S−σ)·ra·r − [(w−r)·T + q·σ − r·S],
    // w = the CACHE-WRITE tier (#4956: fold replay re-uploads at the write
    // premium — same contract as kernel/src/cache-report.ts/acp_cache),
    // rounded to 4 decimals at the summary boundary (display precision).
    const perTurn = (50000 - 5000) * 10 * 0.3; // 135000
    const oneTime = (3.75 - 0.3) * 3000 + 15 * 5000 - 0.3 * 50000; // 70350
    const expectSaved = Math.round(((perTurn - oneTime) / 1e6) * 1e4) / 1e4; // 0.0647
    assert.ok(row1!.savedUsd !== undefined && Math.abs(row1!.savedUsd! - expectSaved) < 1e-9, `savedUsd ${row1!.savedUsd}`);
    // #4899 v3: payback decomposition — the split faces must be exactly the
    // one-time terms of the canonical formula, so gross − spent == savedUsd
    // on screen (no second arithmetic the user can't reconcile).
    const pb1 = row1!.payback;
    assert.ok(pb1 !== undefined, "priced fold session exposes payback");
    const r4 = (x: number) => Math.round(x * 1e4) / 1e4;
    const expectReplay1 = r4(((3.75 - 0.3) * 3000) / 1e6);
    const expectSigma1 = r4((15 * 5000) / 1e6);
    const expectCredit1 = r4((0.3 * 50000) / 1e6);
    const expectSpent1 = r4(expectReplay1 + expectSigma1 - expectCredit1);
    assert.ok(Math.abs((pb1!.replayUsd ?? 0) - expectReplay1) < 1e-9, `replay ${pb1?.replayUsd}`);
    assert.ok(Math.abs((pb1!.sigmaUsd ?? 0) - expectSigma1) < 1e-9, `sigma ${pb1?.sigmaUsd}`);
    assert.ok(Math.abs((pb1!.creditUsd ?? 0) - expectCredit1) < 1e-9, `credit ${pb1?.creditUsd}`);
    assert.ok(Math.abs((pb1!.spentUsd ?? 0) - expectSpent1) < 1e-9, `spent ${pb1?.spentUsd}`);
    assert.equal(pb1!.actualTurns, 10, "Σ post-fold requests");
    assert.ok(Math.abs((pb1!.breakevenTurns ?? 0) - Math.round((expectSpent1 / (0.135 / 10)) * 100) / 100) < 1e-9, `beTurns ${pb1?.breakevenTurns}`);
    // Persisted ledger present ⇒ spend reads as exact (no estimated flag);
    // gross-$ face rides the same live profile r=0.3.
    assert.equal(row1!.costUsd?.estimated, undefined, "persisted spend ledger is exact, not estimated");
    assert.ok(Math.abs((row1!.savedUsdGross ?? 0) - 0.135) < 1e-9, `savedUsdGross ${row1!.savedUsdGross}`);
    const row2 = list.find((s) => s.id === "web-money-2");
    assert.ok(row2);
    assert.equal(row2!.costUsd, undefined, "unpriced: no spend row, tokens only");
    assert.equal(row2!.savedUsd, undefined, "no stamped profile: never priced on fabricated defaults");
    const row4 = list.find((s) => s.id === "web-money-4");
    assert.ok(row4);
    assert.equal(
        row4!.savedUsd,
        undefined,
        "ratio profile without the absolute flag is never billed as $/Mtok (#4899 follow-up)",
    );
    // Anchored ratio: kernel-default-filled {w:1,r:0.1,q:4} × input 3 →
    // {w:3,r:0.3,q:12}: perTurn=(50000−5000)·10·0.3=135000, oneTime=(3−0.3)·3000+12·5000−0.3·50000=53100.
    const expectAnchored = Math.round(((135000 - 53100) / 1e6) * 1e4) / 1e4;
    const row5 = list.find((s) => s.id === "web-money-5");
    assert.ok(row5);
    assert.ok(row5!.savedUsd !== undefined && Math.abs(row5!.savedUsd! - expectAnchored) < 1e-9, `anchored savedUsd ${row5!.savedUsd}`);
    // Anchored profile {w:3,r:0.3,q:12}: spent == the anchored oneTime terms.
    const pb5 = row5!.payback;
    assert.ok(pb5 !== undefined, "anchored session exposes payback too");
    // v5: each priced session carries the exact tier rates its faces used
    // (live table {w:3.75, r:0.3, q:15} beats the stamp; anchored ratio keeps
    // q=12). #4956: w is the cacheWrite tier, NOT input — positive pin.
    assert.deepEqual(row1!.rates, { w: 3.75, r: 0.3, q: 15 }, "live tier rates exposed");
    assert.ok(row5!.rates && Math.abs(row5!.rates!.w - 3) < 1e-9 && Math.abs(row5!.rates!.r - 0.3) < 1e-9 && Math.abs(row5!.rates!.q - 12) < 1e-9,
        `anchored ratio rates (kernel 0.1×input → r) ${JSON.stringify(row5!.rates)}`);
    const expectSpent5 = r4(r4(((3 - 0.3) * 3000) / 1e6) + r4((12 * 5000) / 1e6) - expectCredit1);
    assert.ok(Math.abs((pb5!.spentUsd ?? 0) - expectSpent5) < 1e-9, `anchored spent ${pb5?.spentUsd}`);
    assert.equal(pb5!.actualTurns, 10);

    const ov = await buildOverview();
    assert.ok(Math.abs(ov.costUsdTotal - (0.003 + 0.00012 + 0.000375 + 0.03)) < 1e-12, "overview spend total");
    // Per-tier split must reconcile with the total so each overview token
    // card's ≈$ line sums back to the 花费 card.
    const cu1 = ov.costUsdSplitTotal;
    assert.ok(cu1 !== undefined, "priced sessions expose the tier split");
    assert.ok(Math.abs(cu1!.i - r4(0.003)) < 1e-9 && Math.abs(cu1!.r - r4(0.00012)) < 1e-9 && Math.abs(cu1!.w - r4(0.000375)) < 1e-9 && Math.abs(cu1!.o - r4(0.03)) < 1e-9, `split ${JSON.stringify(cu1)}`);
    assert.ok(Math.abs((cu1!.i + cu1!.r + cu1!.w + cu1!.o) - ov.costUsdTotal) < 3e-4, "tiers sum to the spend card");
    assert.ok(Math.abs(ov.savedUsdTotal - (expectSaved + expectAnchored)) < 1e-9, "overview saved-$ total includes both priced sessions");
    // Both priced fold sessions share r=0.3 → gross faces sum to 2×0.135.
    assert.ok(Math.abs((ov.savedUsdGrossTotal ?? 0) - 0.27) < 1e-9, `savedUsdGrossTotal ${ov.savedUsdGrossTotal}`);
    // Fleet payback aggregation: only the two fold-priced sessions contribute
    // (unpriced + unanchored-ratio sessions stay out — never fabricated $).
    assert.ok(ov.paybackUsdTotal !== undefined, "overview carries fleet payback");
    assert.equal(ov.paybackUsdTotal!.turns, 20, "Σ post-fold turns across priced folds");
    assert.ok(Math.abs(ov.paybackUsdTotal!.spent - (expectSpent1 + expectSpent5)) < 1e-9, `fleet spent ${ov.paybackUsdTotal?.spent}`);
    assert.ok(Math.abs(ov.paybackUsdTotal!.saved - 0.27) < 1e-9, `fleet saved ${ov.paybackUsdTotal?.saved}`);
    assert.equal(ov.hasMoneyData, true, "money totals exist when any session is priced");
    // v5: concrete multipliers — fold count + ONE rate triple only while the
    // whole fleet prices at identical tiers; row1 (q=15) vs row5 (q=12) mix
    // them ⇒ no single fleet-wide formula line.
    assert.equal(ov.foldsTotal, 4, "every session in this fixture folded once");
    if (ov.moneyRates !== undefined) assert.fail(`mixed-tier fleet must not print one rate: ${JSON.stringify(ov.moneyRates)}`);

    // A world with no prices anywhere reports hasMoneyData=false (dash, not $0).
    resetState();
    seedSession("web-money-3", "claude-nobody");
    const ov2 = await buildOverview();
    assert.equal(ov2.hasMoneyData, false);
    assert.equal(ov2.costUsdTotal, 0);
    assert.equal(ov2.costUsdSplitTotal, undefined, "no priced sessions → no tier split either");
    assert.equal(ov2.savedUsdTotal, 0);
    assert.equal(ov2.paybackUsdTotal, undefined, "no priced folds → no fleet payback line");
    if (ov2.moneyRates !== undefined) assert.fail(`no priced sessions but got ${JSON.stringify(ov2.moneyRates)}`);
    assert.equal(ov2.foldsTotal, 0);
});

test("#4899 legacy sessions: $ faces derive LIVE from the current price table (no stamps needed)", async () => {
    resetState();
    const legacy = getSession("web-legacy-1", { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
    legacy.metadata.lastModel = "claude-bill";
    legacy.stats.requests = 2;
    legacy.stats.inputTokens = 1_000_000;
    legacy.stats.cachedTokens = 500_000;
    legacy.stats.outputTokens = 10_000;
    legacy.metadata.cacheLedger = { folds: [{ S: 50000, sigma: 5000, T: 3000, requestsAfter: 10 }] };

    const list = await buildSessionList();
    const row = list.find((s) => s.id === "web-legacy-1");
    assert.ok(row);
    // Live estimate from the registry {input:3, output:15, cache_read:0.3}:
    // fresh 500k@3 + cached 500k@0.3 + output 10k@15 = 1.5 + 0.15 + 0.15.
    assert.equal(row!.costUsd?.estimated, true, "live-derived spend is flagged estimated");
    assert.ok(row!.costUsd && Math.abs(row!.costUsd.total - 1.8) < 1e-12, `spend ${row!.costUsd?.total}`);
    // Folds priced at the same live tiers: perTurn=(45000)·10·0.3=135000,
    // oneTime=(3.75−0.3)·3000+15·5000−0.3·50000=70350 → 0.0647 (w = cacheWrite,
    // #4956).
    assert.ok(row!.savedUsd !== undefined && Math.abs(row!.savedUsd! - 0.0647) < 1e-9, `savedUsd ${row!.savedUsd}`);
    assert.ok(Math.abs((row!.savedUsdGross ?? 0) - 0.135) < 1e-9, `savedUsdGross ${row!.savedUsdGross}`);
    // #4899 v3: legacy sessions get the same payback view; output splits into
    // normal vs summary-generation tokens (σ of the fold = 5000).
    assert.ok(row!.payback !== undefined, "legacy fold session exposes payback");
    assert.ok(Math.abs((row!.payback!.sigmaUsd ?? 0) - r4((15 * 5000) / 1e6)) < 1e-9, `legacy sigma ${row!.payback?.sigmaUsd}`);
    assert.ok(Math.abs((row!.payback!.normalOutputUsd ?? 0) - r4(((10_000 - 5000) * 15) / 1e6)) < 1e-9, `normal output ${row!.payback?.normalOutputUsd}`);
    assert.equal(row!.payback!.actualTurns, 10);
    const ov = await buildOverview();
    assert.equal(ov.hasMoneyData, true, "live estimate counts as money data");
    assert.ok(Math.abs(ov.costUsdTotal - 1.8) < 1e-12, `overview spend ${ov.costUsdTotal}`);
    // Live-estimate split: 500k fresh @3 + 500k cached @0.3 + 10k output @15.
    const cul = ov.costUsdSplitTotal;
    assert.ok(cul && Math.abs(cul.i - 1.5) < 1e-9 && Math.abs(cul.r - 0.15) < 1e-9 && cul.w === 0 && Math.abs(cul.o - 0.15) < 1e-9, `legacy split ${JSON.stringify(cul)}`);
    assert.ok(ov.paybackUsdTotal && Math.abs(ov.paybackUsdTotal.turns - 10) < 1e-9 && ov.paybackUsdTotal.saved === r4(0.135 * 1), `legacy fleet payback turns=${ov.paybackUsdTotal?.turns} saved=${ov.paybackUsdTotal?.saved}`);
    // v5: a single-tier fleet prints its exact rates inside the formula lines.
    assert.deepEqual(ov.moneyRates, { w: 3.75, r: 0.3, q: 15 }, "single-rate fleet exposes the triple");
    assert.equal(ov.foldsTotal, 1);

    // Editing the price table re-prices immediately (nothing was persisted).
    setBillingOverrides({ "claude-bill": { input: 6, output: 15, cacheRead: 0.3 } });
    const list2 = await buildSessionList();
    const row2 = list2.find((s) => s.id === "web-legacy-1");
    assert.ok(row2!.costUsd && Math.abs(row2!.costUsd.total - (3.0 + 0.15 + 0.15)) < 1e-12, `re-priced ${row2!.costUsd?.total}`);
    // oneTime=(6−0.3)·3000+15·5000−0.3·50000=77100 → (135000−77100)/1e6
    // (#4956 negative direction: the override row carries NO cacheWrite, so
    // w follows the cache_write ?? input fallback and stays at 6).
    assert.ok(row2!.savedUsd !== undefined && Math.abs(row2!.savedUsd! - 0.0579) < 1e-9, `re-priced savedUsd ${row2!.savedUsd}`);
    // v5: the exposed rates follow the edit too — nothing frozen at stamp time.
    assert.deepEqual(row2!.rates, { w: 6, r: 0.3, q: 15 }, `re-priced rates ${JSON.stringify(row2!.rates)}`);
});

test("#4899 v3 payback: a fold whose one-time cost outruns its avoidance reads NOT-yet-paid-back", async () => {
    resetState();
    seedSession("web-payback-pending", "claude-bill");
    const p = getSession("web-payback-pending", { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
    // Tiny S, huge σ: the summary is almost as long as what it replaced — the
    // owner's "is compression worth it?" worst case.
    p.metadata.cacheLedger = { folds: [{ S: 10_000, sigma: 9_000, T: 0, requestsAfter: 1 }] };
    const list = await buildSessionList();
    const row = list.find((s) => s.id === "web-payback-pending");
    assert.ok(row);
    // perTurn=(10000−9000)·1·0.3=300; oneTime=(3−0.3)·0+15·9000−0.3·10000=132000
    // → net=−0.1317 < 0 — money-losing while actualTurns(1) ≪ breakevenTurns(440).
    assert.ok(row!.savedUsd !== undefined && Math.abs(row!.savedUsd! - r4((300 - 132_000) / 1e6)) < 1e-9, `saved ${row?.savedUsd}`);
    const pb = row!.payback;
    assert.ok(pb !== undefined, "exposes payback even for money-losing folds");
    assert.ok(Math.abs((pb!.sigmaUsd ?? 0) - r4((15 * 9_000) / 1e6)) < 1e-9, `sigma ${pb?.sigmaUsd}`);
    assert.ok(Math.abs((pb!.creditUsd ?? 0) - r4((0.3 * 10_000) / 1e6)) < 1e-9, `credit ${pb?.creditUsd}`);
    assert.equal(pb!.replayUsd, 0, "T=0 → no full-price replay term");
    assert.ok(Math.abs((pb!.spentUsd ?? 0) - 0.132) < 1e-9, `spent ${pb?.spentUsd}`);
    assert.equal(pb!.actualTurns, 1);
    assert.ok(Math.abs((pb!.breakevenTurns ?? 0) - 440) < 1e-9, `beTurns ${pb?.breakevenTurns}`);
    // Reconciliation on screen: gross − spent ≈ saved (rounding drift allowed).
    assert.ok(Math.abs((row!.savedUsdGross ?? 0) - (pb!.spentUsd ?? 0) - (row!.savedUsd ?? 0)) < 3e-4, "faces reconcile");
    const ov = await buildOverview();
    assert.ok(ov.paybackUsdTotal !== undefined && ov.paybackUsdTotal.saved - ov.paybackUsdTotal.spent < 0,
        "fleet line shows a negative net while no session has paid back");
    // v5: single-session fleet → fold count + rate triple both printable.
    assert.equal(ov.foldsTotal, 1);
    assert.deepEqual(ov.moneyRates, { w: 3.75, r: 0.3, q: 15 });
});

test("AC-H5: /__bili/pricing and /__bili/dashboard-health discover unpriced models beyond the 8 most recent sessions", async () => {
    resetState();
    const baseTs = Date.now();
    // Seed 10 newest sessions with a priced model so they completely occupy overview.recent (cap 8)
    for (let i = 0; i < 10; i++) {
        const s = getSession(`recent-priced-${i}`, { protocol: "anthropic", upstreamOrigin: "http://api.somehost.com" });
        s.metadata.lastModel = "claude-bill";
        s.stats.requests = 3;
        s.lastSeen = baseTs - i * 1_000;
    }
    // Seed 2 older sessions (positions 11 & 12, strictly beyond recent.slice(0, 8)) carrying unpriced models
    const old1 = getSession("older-unpriced-11", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
    old1.metadata.lastModel = "unpriced-deep-model-alpha";
    old1.stats.requests = 3;
    old1.lastSeen = baseTs - 20_000;

    const old2 = getSession("older-unpriced-12", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
    old2.metadata.lastModel = "unpriced-deep-model-beta";
    old2.stats.requests = 3;
    old2.lastSeen = baseTs - 30_000;

    // Confirm overview.recent still enforces the 8-row UI contract and excludes the older models
    const overview = await buildOverview();
    assert.equal(overview.recent.length, 8, "overview.recent must keep its 8-row UI contract");
    assert.equal(overview.recent.some((s) => s.model === "unpriced-deep-model-alpha" || s.model === "unpriced-deep-model-beta"), false);

    // 1. /__bili/pricing must surface both older unpriced models
    const { status, payload } = await getPricing();
    assert.equal(status, 200);
    const models = payload.models as Array<{ model: string; price: unknown; host?: string }>;
    const alpha = models.find((m) => m.model === "unpriced-deep-model-alpha");
    const beta = models.find((m) => m.model === "unpriced-deep-model-beta");
    assert.ok(alpha, "/__bili/pricing must discover unpriced model in 11th session");
    assert.equal(alpha!.price, null);
    assert.equal(alpha!.host, "daily-cloudcode-pa.googleapis.com");
    assert.ok(beta, "/__bili/pricing must discover unpriced model in 12th session");
    assert.equal(beta!.price, null);

    // 2. /__bili/dashboard-health must also report both older unpriced models
    const srv = await startServer({
        ...loadOptions({}),
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1:9",
        debug: false,
        passthrough: false,
        logFile: "off",
    });
    try {
        await once(srv, "listening");
        const port = (srv.address() as { port: number }).port;
        const resp = await fetch(`http://127.0.0.1:${port}/__bili/dashboard-health`);
        assert.equal(resp.status, 200);
        const health = await resp.json() as { pricing: { totalModels: number; unpricedCount: number; unpricedModels: string[] } };
        assert.ok(health.pricing.unpricedModels.includes("unpriced-deep-model-alpha"), "dashboard-health must include 11th session unpriced model");
        assert.ok(health.pricing.unpricedModels.includes("unpriced-deep-model-beta"), "dashboard-health must include 12th session unpriced model");
        assert.ok(health.pricing.unpricedCount >= 2);
        assert.ok(health.pricing.totalModels >= 3);
    } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
});

test("AC-R2-6: deleting a pricing row in dashboard keeps .cfg-dirty-note visible", async () => {
    const html = renderPage("http://127.0.0.1:8787", "0.1.218");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, "renderPage must include inline <script>");
    const scriptCode = scriptMatch![1]!;

    class PricingMockEl {
        private _id = "";
        get id(): string { return this._id; }
        set id(v: string) {
            this._id = String(v);
            if (this._id) byId.set(this._id, this);
        }
        tagName: string;
        hidden = false;
        disabled = false;
        checked = false;
        type = "";
        value = "";
        textContent = "";
        innerHTML = "";
        className = "";
        style: Record<string, string> = {};
        dataset: Record<string, string> = {};
        children: PricingMockEl[] = [];
        parentElement: PricingMockEl | null = null;
        listeners = new Map<string, Array<(ev: unknown) => void>>();
        attrs = new Map<string, string>();
        classList = {
            set: new Set<string>(),
            add: (...c: string[]) => c.forEach((x) => this.classList.set.add(x)),
            remove: (...c: string[]) => c.forEach((x) => this.classList.set.delete(x)),
            toggle: (c: string, f?: boolean) => { if (f === undefined ? !this.classList.set.has(c) : f) this.classList.set.add(c); else this.classList.set.delete(c); },
            contains: (c: string) => this.classList.set.has(c),
        };
        constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
        setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === "id") { this.id = String(v); byId.set(this.id, this); } }
        getAttribute(k: string) { return this.attrs.get(k) ?? null; }
        removeAttribute(k: string) { this.attrs.delete(k); }
        appendChild(ch: PricingMockEl) { ch.parentElement = this; this.children.push(ch); if (ch.id) byId.set(ch.id, ch); return ch; }
        get options(): PricingMockEl[] { return this.children; }
        get lastChild(): PricingMockEl | null { return this.children[this.children.length - 1] ?? null; }
        removeChild(ch: PricingMockEl | null) {
            if (!ch) return null;
            const idx = this.children.indexOf(ch);
            if (idx >= 0) this.children.splice(idx, 1);
            return ch;
        }
        append(...nodes: Array<PricingMockEl | string>) {
            for (const n of nodes) {
                if (typeof n === "string") {
                    const t = new PricingMockEl("#text");
                    t.textContent = n;
                    this.appendChild(t);
                } else {
                    this.appendChild(n);
                }
            }
        }
        replaceChildren(...nodes: PricingMockEl[]) {
            this.children = [];
            for (const n of nodes) this.appendChild(n);
        }
        remove() {}
        focus() {}
        blur() {}
        scrollIntoView() {}
        addEventListener(type: string, fn: (ev: unknown) => void) {
            const list = this.listeners.get(type) ?? [];
            list.push(fn);
            this.listeners.set(type, list);
        }
        dispatchEvent(ev: Record<string, unknown> & { type: string }) {
            for (const fn of this.listeners.get(ev.type) ?? []) fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev });
        }
        querySelector(sel: string): PricingMockEl | null {
            if (sel === ".cfg-dirty-note") {
                return this.children.find((c) => c.className.split(/\s+/).includes("cfg-dirty-note")) ?? null;
            }
            if (sel.startsWith("#")) return byId.get(sel.slice(1)) ?? null;
            return null;
        }
        querySelectorAll() { return []; }
        closest() { return null; }
        getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    }

    const byId = new Map<string, PricingMockEl>();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
        const el = new PricingMockEl();
        el.id = m[1]!;
        byId.set(el.id, el);
    }

    // Wire the pricing card container so #pricing-fields and .cfg-dirty-note share parentElement as in page.ts
    const pricingCardBody = new PricingMockEl("div");
    const pricingFields = byId.get("pricing-fields")!;
    assert.ok(pricingFields, "#pricing-fields must exist in rendered page");
    const dirtyNote = new PricingMockEl("div");
    dirtyNote.className = "cfg-dirty-note small";
    dirtyNote.hidden = true;
    pricingCardBody.appendChild(pricingFields);
    pricingCardBody.appendChild(dirtyNote);

    const storageMap = new Map<string, string>();
    const mockDoc = {
        hidden: false,
        documentElement: new PricingMockEl("html"),
        body: new PricingMockEl("body"),
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => new PricingMockEl(tag),
        createTextNode: (txt: string) => { const e = new PricingMockEl("#text"); e.textContent = txt; return e; },
        querySelector: (sel: string) => (sel.startsWith("#") ? byId.get(sel.slice(1)) ?? null : null),
        querySelectorAll: () => [],
        addEventListener: () => {},
    };

    const mockWindow: Record<string, unknown> = {
        document: mockDoc,
        location: { hash: "#/config", href: "http://127.0.0.1:8787/#/config", origin: "http://127.0.0.1:8787", pathname: "/" },
        navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
        localStorage: {
            getItem: (k: string) => storageMap.get(k) ?? null,
            setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
            removeItem: (k: string) => { storageMap.delete(k); },
        },
        addEventListener: () => {},
        history: { replaceState: () => {}, pushState: () => {} },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        fetch: async (url: string) => {
            if (url.endsWith("/config")) {
                const body = { path: "D:\\demo\\bili-antigravity.json", raw: "{}", passthrough: { enabled: false, source: null }, providers: {} };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
            }
            if (url.endsWith("/pricing")) {
                const body = {
                    models: [
                        { model: "model-alpha", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, source: "config" }, override: { input: 3, output: 15 } },
                        { model: "model-beta", price: null },
                    ],
                };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
            }
            return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
        },
        URLSearchParams,
        AbortController,
        Event: class { type: string; constructor(t: string) { this.type = t; } },
        console, Date, Math, JSON, Promise, Set, Map, RegExp, Error, Object, Array, Number, String, Boolean, encodeURIComponent, decodeURIComponent,
    };
    mockWindow.window = mockWindow;
    mockWindow.self = mockWindow;
    mockWindow.globalThis = mockWindow;

    const flush = async () => {
        for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
    };

    vm.runInNewContext(scriptCode, mockWindow, { timeout: 5000 });
    await flush();

    assert.ok(pricingFields.innerHTML.includes("model-alpha"), "initial pricing render must include model-alpha");
    assert.ok(pricingFields.innerHTML.includes("model-beta"), "initial pricing render must include model-beta");
    assert.equal(dirtyNote.hidden, true, "dirty note stays hidden immediately after initial load");

    // Click [data-del] on model-alpha (leaving model-beta so renderPricing runs its full branch)
    const makeDelClickTarget = (modelName: string) => {
        const rowStub = {
            getAttribute: (k: string) => (k === "data-model" ? modelName : null),
        };
        const delBtnStub = {
            closest: (sel: string) => (sel === ".price-row" ? rowStub : null),
        };
        return {
            closest: (sel: string) => (sel === "[data-del]" ? delBtnStub : null),
        };
    };

    pricingFields.dispatchEvent({ type: "click", target: makeDelClickTarget("model-alpha") });
    assert.equal(pricingFields.innerHTML.includes("model-alpha"), false, "model-alpha row must be removed");
    assert.equal(pricingFields.innerHTML.includes("model-beta"), true, "model-beta row must remain");
    assert.equal(dirtyNote.hidden, false, "deleting a pricing row must keep .cfg-dirty-note visible");

    // Also verify deleting the final remaining row keeps .cfg-dirty-note visible
    dirtyNote.hidden = true;
    pricingFields.dispatchEvent({ type: "click", target: makeDelClickTarget("model-beta") });
    assert.equal(pricingFields.innerHTML.includes("model-beta"), false, "last pricing row must be removed");
    assert.equal(dirtyNote.hidden, false, "deleting the last pricing row must also show .cfg-dirty-note");
});

test("AC-R3-S3: pricing row delete and add preserve unsaved DOM drafts on sibling rows and keep .cfg-dirty-note visible", async () => {
    const html = renderPage("http://127.0.0.1:8787", "0.1.218");
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch && scriptMatch[1], "renderPage() must emit an inline <script> block");
    const scriptCode = scriptMatch[1];

    class DraftInputEl {
        readonly field: string;
        value: string;
        constructor(field: string, initial: string) {
            this.field = field;
            this.value = initial;
        }
    }
    class DraftRowEl {
        readonly model: string;
        readonly inputs = new Map<string, DraftInputEl>();
        constructor(model: string) {
            this.model = model;
        }
        getAttribute(name: string): string | null {
            return name === "data-model" ? this.model : null;
        }
        querySelector(sel: string): DraftInputEl | null {
            const m = sel.match(/^\[data-f="([^"]+)"\]$/);
            return m ? (this.inputs.get(m[1]!) ?? null) : null;
        }
    }

    const decodeAttr = (s: string) =>
        s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

    class DraftMockEl {
        private _id = "";
        get id(): string { return this._id; }
        set id(v: string) {
            this._id = String(v);
            if (this._id) byId.set(this._id, this);
        }
        value = "";
        type = "";
        checked = false;
        disabled = false;
        hidden = false;
        textContent = "";
        className = "";
        dataset: Record<string, string> = {};
        style: Record<string, string> = {};
        parentElement: DraftMockEl | null = null;
        children: DraftMockEl[] = [];
        rows: DraftRowEl[] = [];
        attrs = new Map<string, string>();
        private _innerHTML = "";
        private listeners = new Map<string, Array<(ev: unknown) => void>>();
        classList = {
            add: (...c: string[]) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...c])].join(" "); },
            remove: (...c: string[]) => { this.className = this.className.split(/\s+/).filter((x) => x && !c.includes(x)).join(" "); },
            toggle: (c: string, force?: boolean) => {
                const has = this.className.split(/\s+/).includes(c);
                const on = force === undefined ? !has : Boolean(force);
                if (on) this.classList.add(c);
                else this.classList.remove(c);
            },
            contains: (c: string) => this.className.split(/\s+/).includes(c),
        };
        tagName: string;
        constructor(tagName = "div") {
            this.tagName = tagName;
        }
        get innerHTML(): string {
            return this._innerHTML;
        }
        set innerHTML(val: string) {
            this._innerHTML = String(val);
            if (this.id === "pricing-fields") {
                const parsed: DraftRowEl[] = [];
                const chunks = this._innerHTML.split('<div class="price-row" ');
                for (let i = 1; i < chunks.length; i++) {
                    const chunk = chunks[i]!;
                    const modelMatch = chunk.match(/data-model="([^"]*)"/);
                    if (!modelMatch) continue;
                    const row = new DraftRowEl(decodeAttr(modelMatch[1]!));
                    for (const inp of chunk.matchAll(/data-f="([^"]+)"\s+value="([^"]*)"/g)) {
                        row.inputs.set(inp[1]!, new DraftInputEl(inp[1]!, decodeAttr(inp[2]!)));
                    }
                    parsed.push(row);
                }
                this.rows = parsed;
            }
        }
        appendChild(c: DraftMockEl) { c.parentElement = this; this.children.push(c); if (c.id) byId.set(c.id, c); return c; }
        get options(): DraftMockEl[] { return this.children; }
        get lastChild(): DraftMockEl | null { return this.children[this.children.length - 1] ?? null; }
        removeChild(ch: DraftMockEl | null) {
            if (!ch) return null;
            const idx = this.children.indexOf(ch);
            if (idx >= 0) this.children.splice(idx, 1);
            return ch;
        }
        append(...nodes: Array<DraftMockEl | string>) {
            for (const n of nodes) {
                if (typeof n === "string") {
                    const t = new DraftMockEl("#text");
                    t.textContent = n;
                    this.appendChild(t);
                } else {
                    this.appendChild(n);
                }
            }
        }
        replaceChildren(...nodes: DraftMockEl[]) {
            this.children = [];
            for (const n of nodes) this.appendChild(n);
        }
        remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((x) => x !== this); }
        setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); if (k === "id") this.id = String(v); }
        getAttribute(k: string) { return this.attrs.get(k) ?? null; }
        removeAttribute(k: string) { this.attrs.delete(k); }
        focus() {}
        blur() {}
        select() {}
        scrollIntoView() {}
        addEventListener(type: string, fn: (ev: unknown) => void) {
            const list = this.listeners.get(type) ?? [];
            list.push(fn);
            this.listeners.set(type, list);
        }
        dispatchEvent(ev: Record<string, unknown> & { type: string }) {
            for (const fn of this.listeners.get(ev.type) ?? []) fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev });
        }
        querySelector(sel: string): DraftMockEl | null {
            if (sel === ".cfg-dirty-note") {
                return this.children.find((c) => c.className.split(/\s+/).includes("cfg-dirty-note")) ?? null;
            }
            if (sel.startsWith("#")) return byId.get(sel.slice(1)) ?? null;
            return null;
        }
        querySelectorAll(sel: string) {
            if (sel === ".price-row") return this.rows;
            return [];
        }
        closest() { return null; }
        getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
    }

    const byId = new Map<string, DraftMockEl>();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
        const el = new DraftMockEl();
        el.id = m[1]!;
        byId.set(el.id, el);
    }

    const pricingCardBody = new DraftMockEl("div");
    const pricingFields = byId.get("pricing-fields")!;
    assert.ok(pricingFields, "#pricing-fields must exist in rendered page");
    const dirtyNote = new DraftMockEl("div");
    dirtyNote.className = "cfg-dirty-note small";
    dirtyNote.hidden = true;
    pricingCardBody.appendChild(pricingFields);
    pricingCardBody.appendChild(dirtyNote);

    const savedPayloads: unknown[] = [];
    const storageMap = new Map<string, string>();
    const mockDoc = {
        hidden: false,
        documentElement: new DraftMockEl("html"),
        body: new DraftMockEl("body"),
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => new DraftMockEl(tag),
        createTextNode: (txt: string) => { const e = new DraftMockEl("#text"); e.textContent = txt; return e; },
        querySelector: (sel: string) => (sel.startsWith("#") ? byId.get(sel.slice(1)) ?? null : null),
        querySelectorAll: () => [],
        addEventListener: () => {},
    };

    const mockWindow: Record<string, unknown> = {
        document: mockDoc,
        location: { hash: "#/config", href: "http://127.0.0.1:8787/#/config", origin: "http://127.0.0.1:8787", pathname: "/" },
        navigator: { language: "zh-CN", clipboard: { writeText: async () => {} } },
        localStorage: {
            getItem: (k: string) => storageMap.get(k) ?? null,
            setItem: (k: string, v: string) => { storageMap.set(k, String(v)); },
            removeItem: (k: string) => { storageMap.delete(k); },
        },
        addEventListener: () => {},
        history: { replaceState: () => {}, pushState: () => {} },
        matchMedia: () => ({ matches: false, addEventListener: () => {} }),
        requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        fetch: async (url: string, init?: { method?: string; body?: string }) => {
            if (url.endsWith("/config") && init?.method === "PUT") {
                savedPayloads.push(JSON.parse(init.body ?? "{}"));
                const body = { ok: true, applied: ["billing.prices"] };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
            }
            if (url.endsWith("/config")) {
                const body = { path: "D:\\demo\\bili-antigravity.json", raw: "{}", passthrough: { enabled: false, source: null }, providers: {} };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
            }
            if (url.endsWith("/pricing")) {
                const body = {
                    models: [
                        { model: "model-alpha", price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, source: "registry" }, override: { input: 3, output: 15 } },
                        { model: "model-beta", price: { input: 1, output: 5, source: "registry" }, override: null },
                    ],
                };
                return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
            }
            return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
        },
        URLSearchParams,
        AbortController,
        Event: class { type: string; constructor(t: string) { this.type = t; } },
        console, Date, Math, JSON, Promise, Set, Map, RegExp, Error, Object, Array, Number, String, Boolean, encodeURIComponent, decodeURIComponent,
    };
    mockWindow.window = mockWindow;
    mockWindow.self = mockWindow;
    mockWindow.globalThis = mockWindow;

    const flush = async () => {
        for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
    };

    vm.runInNewContext(scriptCode, mockWindow, { timeout: 5000 });
    await flush();

    // 1. Edit model-alpha unsaved draft values in the DOM
    const alphaRow1 = pricingFields.rows.find((r) => r.model === "model-alpha");
    assert.ok(alphaRow1, "model-alpha row must be rendered");
    alphaRow1!.querySelector('[data-f="input"]')!.value = "9.5";
    alphaRow1!.querySelector('[data-f="output"]')!.value = "42.25";
    alphaRow1!.querySelector('[data-f="cacheRead"]')!.value = "0.75";
    alphaRow1!.querySelector('[data-f="cacheWrite"]')!.value = "1.5";
    pricingFields.dispatchEvent({ type: "input" });
    assert.equal(dirtyNote.hidden, false, "editing inputs must mark pricing dirty");

    // 2. Delete sibling row model-beta -> model-alpha's unsaved draft must survive re-render
    const makeDelClickTarget = (modelName: string) => ({
        closest: (sel: string) =>
            sel === "[data-del]"
                ? { closest: (s2: string) => (s2 === ".price-row" ? { getAttribute: (k: string) => (k === "data-model" ? modelName : null) } : null) }
                : null,
    });
    pricingFields.dispatchEvent({ type: "click", target: makeDelClickTarget("model-beta") });
    assert.equal(pricingFields.rows.some((r) => r.model === "model-beta"), false, "model-beta must be deleted");
    const alphaRowAfterDel = pricingFields.rows.find((r) => r.model === "model-alpha");
    assert.ok(alphaRowAfterDel, "model-alpha must remain after deleting model-beta");
    assert.equal(alphaRowAfterDel!.querySelector('[data-f="input"]')!.value, "9.5", "unsaved input draft must survive sibling delete");
    assert.equal(alphaRowAfterDel!.querySelector('[data-f="output"]')!.value, "42.25", "unsaved output draft must survive sibling delete");
    assert.equal(alphaRowAfterDel!.querySelector('[data-f="cacheRead"]')!.value, "0.75", "unsaved cacheRead draft must survive sibling delete");
    assert.equal(alphaRowAfterDel!.querySelector('[data-f="cacheWrite"]')!.value, "1.5", "unsaved cacheWrite draft must survive sibling delete");
    assert.equal(dirtyNote.hidden, false, ".cfg-dirty-note must remain visible after sibling delete");

    // 3. Add a new model row model-gamma -> model-alpha's unsaved draft must also survive re-render
    byId.get("pricing-add-model")!.value = "model-gamma";
    byId.get("pricing-add-btn")!.dispatchEvent({ type: "click" });
    assert.ok(pricingFields.rows.some((r) => r.model === "model-gamma"), "model-gamma must be appended");
    const alphaRowAfterAdd = pricingFields.rows.find((r) => r.model === "model-alpha");
    assert.equal(alphaRowAfterAdd!.querySelector('[data-f="input"]')!.value, "9.5", "unsaved input draft must survive add-model");
    assert.equal(alphaRowAfterAdd!.querySelector('[data-f="output"]')!.value, "42.25", "unsaved output draft must survive add-model");
    assert.equal(dirtyNote.hidden, false, ".cfg-dirty-note must remain visible after add-model");

    // 4. Saving persists the preserved draft values accurately
    byId.get("save-pricing")!.dispatchEvent({ type: "click" });
    await flush();
    assert.equal(savedPayloads.length, 1, "save-pricing must PUT config once");
    assert.deepEqual(savedPayloads[0], {
        billing: {
            prices: {
                "model-alpha": { input: 9.5, output: 42.25, cacheRead: 0.75, cacheWrite: 1.5 },
            },
        },
    });
});
