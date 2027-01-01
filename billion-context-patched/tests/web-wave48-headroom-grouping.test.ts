import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _resetSessionsForTest, getSession } from "../src/session.ts";
import { WEB_CLIENT } from "../src/web/client.ts";
import { MESSAGES, translate } from "../src/web/i18n.ts";
import { renderPage } from "../src/web/page.ts";
import { computeNativeHeadroom, extractRedactedProjectName } from "../src/web/session-headroom-project.ts";
import {
    _resetDiskCacheForTest,
    buildSessionDetail,
    buildSessionList,
    buildSessionPage,
} from "../src/web/sessions-data.ts";
import { WEB_STYLES } from "../src/web/styles.ts";

process.env.NODE_ENV = "test";

test("Wave 4.8 headroom: resolves Gemini 4 (512K) and Claude (840K) tiers with exact boundary thresholds", () => {
    // Gemini 4 family -> 512,000 decimal cliff (even if contextWindow is misconfigured to 1M)
    for (const model of [
        "gemini-4-neon-xhigh",
        "gemini-4-carbon-xhigh",
        "gemini-4-hydrogen",
        "gemini-pro-orchestrator-neon",
        "models/gemini-4-neon",
    ]) {
        const hr = computeNativeHeadroom({ currentTokens: 256_000, model, contextWindow: 1_000_000 });
        assert.equal(hr.cliffTokens, 512_000, `${model} must use 512K cliff`);
        assert.equal(hr.tier, "512k");
        assert.equal(hr.remainingTokens, 256_000);
        assert.equal(hr.overflowTokens, 0);
        assert.equal(hr.utilizationPct, 50);
        assert.equal(hr.level, "ok");
    }

    // Claude family -> 840,000 decimal cliff
    for (const model of [
        "claude-opus-4-6",
        "claude-sonnet-4-6",
        "claude-opus-5-5-high",
        "vertex/claude-haiku-5-5",
    ]) {
        const hr = computeNativeHeadroom({ currentTokens: 420_000, model });
        assert.equal(hr.cliffTokens, 840_000, `${model} must use 840K cliff`);
        assert.equal(hr.tier, "840k");
        assert.equal(hr.remainingTokens, 420_000);
        assert.equal(hr.utilizationPct, 50);
        assert.equal(hr.level, "ok");
    }

    // Fallback when model absent: contextWindow >= 800K -> 840K, else 512K
    assert.equal(computeNativeHeadroom({ currentTokens: 100_000, contextWindow: 840_000 }).cliffTokens, 840_000);
    assert.equal(computeNativeHeadroom({ currentTokens: 100_000, contextWindow: 1_000_000 }).tier, "840k");
    assert.equal(computeNativeHeadroom({ currentTokens: 100_000, contextWindow: 512_000 }).cliffTokens, 512_000);
    assert.equal(computeNativeHeadroom({ currentTokens: 100_000 }).tier, "512k");

    // Exact 512K severity boundaries (75% = 384,000; 90% = 460,800)
    const gBelowWarn = computeNativeHeadroom({ currentTokens: 383_999, model: "gemini-4-neon" });
    assert.equal(gBelowWarn.level, "ok");
    assert.ok(gBelowWarn.utilizationPct < 75, "ok level must never display >=75%");

    const gAtWarn = computeNativeHeadroom({ currentTokens: 384_000, model: "gemini-4-neon" });
    assert.equal(gAtWarn.level, "warn");
    assert.equal(gAtWarn.utilizationPct, 75);
    assert.equal(gAtWarn.remainingTokens, 128_000);

    const gBelowCrit = computeNativeHeadroom({ currentTokens: 460_799, model: "gemini-4-neon" });
    assert.equal(gBelowCrit.level, "warn");
    assert.ok(gBelowCrit.utilizationPct < 90, "warn level must never display >=90%");

    const gAtCrit = computeNativeHeadroom({ currentTokens: 460_800, model: "gemini-4-neon" });
    assert.equal(gAtCrit.level, "critical");
    assert.equal(gAtCrit.utilizationPct, 90);
    assert.equal(gAtCrit.remainingTokens, 51_200);

    const gOver = computeNativeHeadroom({ currentTokens: 540_000, model: "gemini-4-neon" });
    assert.equal(gOver.level, "critical");
    assert.equal(gOver.remainingTokens, 0);
    assert.equal(gOver.overflowTokens, 28_000);
    assert.equal(gOver.utilizationPct, 105.5);

    // Exact 840K severity boundaries (75% = 630,000; 90% = 756,000)
    assert.equal(computeNativeHeadroom({ currentTokens: 629_999, model: "claude-opus-4-6" }).level, "ok");
    const cAtWarn = computeNativeHeadroom({ currentTokens: 630_000, model: "claude-opus-4-6" });
    assert.equal(cAtWarn.level, "warn");
    assert.equal(cAtWarn.remainingTokens, 210_000);
    assert.equal(computeNativeHeadroom({ currentTokens: 755_999, model: "claude-opus-4-6" }).level, "warn");
    const cAtCrit = computeNativeHeadroom({ currentTokens: 756_000, model: "claude-opus-4-6" });
    assert.equal(cAtCrit.level, "critical");
    assert.equal(cAtCrit.remainingTokens, 84_000);
    const cOver = computeNativeHeadroom({ currentTokens: 900_000, model: "claude-opus-4-6" });
    assert.equal(cOver.overflowTokens, 60_000);
    assert.equal(cOver.remainingTokens, 0);

    // Defensive clamping on negative / NaN / Infinity
    for (const bad of [-500, Number.NaN, Number.POSITIVE_INFINITY]) {
        const hr = computeNativeHeadroom({ currentTokens: bad, model: "gemini-4-neon" });
        assert.equal(hr.currentTokens, 0);
        assert.equal(hr.remainingTokens, 512_000);
        assert.equal(hr.level, "ok");
    }
});

test("Wave 4.8 project extraction: parses Windows/POSIX/WSL paths while strictly redacting usernames, drives, and secrets (RED LINE #3)", () => {
    // Windows drive & nested file paths
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "D:\\billion-context" } }), "billion-context");
    assert.equal(
        extractRedactedProjectName({ metadata: { workspaceRoot: "D:\\billion-context\\billion-context-patched\\src\\web\\client.ts" } }),
        "billion-context",
    );
    assert.equal(extractRedactedProjectName({ metadata: { projectDir: "E:\\work\\my-service\\README.md" } }), "my-service");

    // Windows user-home paths: strip drive, Users, username, and generic containers
    assert.equal(
        extractRedactedProjectName({ metadata: { cwd: "C:\\Users\\alice\\projects\\demo-app\\src\\index.ts" } }),
        "demo-app",
    );
    assert.equal(
        extractRedactedProjectName({ metadata: { cwd: "C:\\Users\\alice\\source\\repos\\cool-tool" } }),
        "cool-tool",
    );
    assert.equal(
        extractRedactedProjectName({ metadata: { cwd: "C:\\Users\\Alice Smith\\OneDrive\\Documents\\Projects\\My Web App" } }),
        "My Web App",
    );
    // Antigravity worktree path: strip C:\Users\<user>\.gemini\antigravity\worktrees\<uuid>\
    assert.equal(
        extractRedactedProjectName({
            metadata: {
                cwd: "C:\\Users\\alice\\.gemini\\antigravity\\worktrees\\22ab8c8e-090e-4d56-9ed8-7e58f1c6a39e\\swarm-web-dashboard-1d505ff3\\billion-context-patched",
            },
        }),
        "swarm-web-dashboard-1d505ff3",
    );

    // WSL, Git Bash / MSYS2, POSIX, and file:/// URI paths
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "/mnt/d/billion-context/src/index.ts" } }), "billion-context");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "/mnt/c/Users/bob/workspace/svc-core" } }), "svc-core");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "/c/Users/secretuser/projects/my-app" } }), "my-app");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "/d/billion-context" } }), "billion-context");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "/d/billion-context/src/index.ts" } }), "billion-context");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "\\\\wsl$\\Ubuntu\\home\\bob\\repos\\rust-proxy\\Cargo.toml" } }), "rust-proxy");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\secretuser\\projects\\my-app" } }), "my-app");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "\\\\wsl$\\Ubuntu\\mnt\\d\\billion-context\\README.md" } }), "billion-context");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "\\\\wsl.localhost\\Ubuntu-24.04\\home\\bob\\my-cli" } }), "my-cli");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "/Users/jane.doe/code/web-portal/package.json" } }), "web-portal");
    assert.equal(extractRedactedProjectName({ metadata: { cwd: "/home/charlie/projects/data-pipe" } }), "data-pipe");
    assert.equal(extractRedactedProjectName({ title: "Inspect file:///D:/billion-context/AGENTS.md" }), "billion-context");
    assert.equal(extractRedactedProjectName({ title: "Open file:///C:/Users/alice/projects/my%20app/index.ts" }), "my app");

    // Free-text Chinese and English session titles
    assert.equal(extractRedactedProjectName({ title: "帮我优化 D:\\billion-context 的压缩性能" }), "billion-context");
    assert.equal(extractRedactedProjectName({ title: "排查 /c/Users/secretuser/projects/my-app 的问题" }), "my-app");
    assert.equal(extractRedactedProjectName({ hostTitle: "Fix C:\\Users\\alice\\projects\\alpha-repo\\src\\app.ts crash" }), "alpha-repo");
    assert.equal(extractRedactedProjectName({ title: "你好，帮我写一段排序算法" }), undefined);
    assert.equal(extractRedactedProjectName({ title: "See https://example.com/a/foo-bar for docs" }), undefined);
    // SW-8: free-text HTTP/API route segments must never match MSYS2 drive extraction
    assert.equal(extractRedactedProjectName({ title: "Fix GET /v/api/users 500 error" }), undefined);
    assert.equal(extractRedactedProjectName({ title: "Inspect /r/sessions pagination handler" }), undefined);
    assert.equal(extractRedactedProjectName({ firstBlockHint: "POST /a/auth/refresh returned 401" }), undefined);
    assert.equal(extractRedactedProjectName({ title: "Debug /d/projects/demo-app/src/index.ts" }), "demo-app");

    // SW-8: running OS username must be pre-seeded in blockedUsers even outside Users/<name>
    const runtimeUsers = new Set<string>();
    try {
        const u = userInfo().username.trim();
        if (u.length >= 2) runtimeUsers.add(u);
    } catch { /* ignore */ }
    try {
        const leaf = path.basename(homedir().replace(/[/\\]+$/, "")).trim();
        if (leaf.length >= 2) runtimeUsers.add(leaf);
    } catch { /* ignore */ }
    for (const currentUser of runtimeUsers) {
        assert.equal(
            extractRedactedProjectName({ metadata: { cwd: `D:\\${currentUser}\\app` } }),
            undefined,
            `must never leak runtime OS username ${currentUser} from non-home path`,
        );
        assert.equal(
            extractRedactedProjectName({ metadata: { projectName: currentUser } }),
            undefined,
            `must never leak runtime OS username ${currentUser} from explicit projectName`,
        );
    }

    // RED LINE #3 security: MUST NEVER leak usernames, user home roots, OS dirs, secrets, IPs, emails, UNC shares, or path traversal
    const forbiddenCases = [
        { metadata: { cwd: "C:\\Users\\secretuser" } },
        { metadata: { cwd: "C:\\Users\\secretuser\\" } },
        { metadata: { cwd: "C:\\Users\\secretuser\\Desktop\\notes.txt" } },
        { metadata: { cwd: "C:\\Users\\secretuser\\.ssh\\id_rsa" } },
        { metadata: { cwd: "C:\\Users\\secretuser\\AppData\\Local\\Temp\\foo" } },
        { metadata: { cwd: "C:\\Users\\alice\\alice" } },
        { metadata: { cwd: "C:\\Users\\alice", projectName: "alice" } },
        { metadata: { cwd: "C:\\Windows\\System32\\cmd.exe" } },
        { metadata: { cwd: "/home/secretuser" } },
        { metadata: { cwd: "/Users/secretuser" } },
        { metadata: { cwd: "/c/Users/secretuser" } },
        { metadata: { cwd: "/c/Users/secretuser/Desktop/notes.txt" } },
        { metadata: { cwd: "/c/Users/secretuser", projectName: "secretuser" } },
        { metadata: { cwd: "/d/" } },
        { metadata: { cwd: "\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\secretuser" } },
        { metadata: { cwd: "\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\secretuser\\Desktop\\notes.txt" } },
        { metadata: { cwd: "\\\\wsl$\\Ubuntu\\mnt\\c\\Windows\\System32\\cmd.exe" } },
        { metadata: { cwd: "\\\\wsl$\\Ubuntu\\etc\\passwd" } },
        { metadata: { cwd: "/etc/passwd" } },
        { metadata: { cwd: "/tmp/scratch" } },
        { metadata: { cwd: `D:\\projects\\${["ghp", "1234567890abcdef1234567890abcdef1234"].join("_")}` } },
        { metadata: { cwd: `D:\\projects\\${["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz012345"].join("-")}` } },
        { metadata: { cwd: `D:\\projects\\${["AKIA", "IOSFODNN7EXAMPLE"].join("")}` } },
        { metadata: { cwd: "D:\\projects\\192.168.1.42" } },
        { metadata: { cwd: "D:\\projects\\alice@corp.example.com" } },
        { metadata: { cwd: "\\\\192.168.1.50\\share\\secret-proj" } },
        { metadata: { cwd: "C:\\Users\\alice\\projects\\..\\..\\..\\Windows\\System32" } },
        { metadata: { cwd: "D:\\projects\\..\\secret" } },
        { metadata: { projectName: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.sig" } },
        { metadata: { projectName: "<img src=x onerror=alert(1)>" } },
    ];
    for (const input of forbiddenCases) {
        const res = extractRedactedProjectName(input);
        assert.equal(res, undefined, `must reject sensitive/unsafe input: ${JSON.stringify(input)}, got ${String(res)}`);
    }
});

test("Wave 4.8 sessions-data: exposes nativeHeadroom & redacted projectName across list, search page, and detail without PII leakage", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bili-w48-"));
    const prevSessionsDir = process.env.BILI_SESSIONS_DIR;
    process.env.BILI_SESSIONS_DIR = dir;
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    _resetDiskCacheForTest();
    try {
        const sGem = getSession("w48-gem-crit", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        sGem.meta.title = "优化 C:\\Users\\secret_user_99\\projects\\billion-context\\src\\index.ts";
        sGem.metadata.lastModel = "gemini-4-neon-xhigh";
        sGem.metadata.effectiveContextLimit = 512_000;
        sGem.stats.requests = 12;
        sGem.stats.contextTokens = 472_000;
        sGem.stats.lastUsageGradeTokens = 472_000;
        sGem.stats.lastInputTokensSource = "usage";

        const sClaude = getSession("w48-claude-warn", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        sClaude.metadata.cwd = "D:\\work\\alpha-app";
        sClaude.metadata.lastModel = "claude-opus-4-6";
        sClaude.metadata.effectiveContextLimit = 840_000;
        sClaude.stats.requests = 8;
        sClaude.stats.contextTokens = 650_000;
        sClaude.stats.lastUsageGradeTokens = 650_000;
        sClaude.stats.lastInputTokensSource = "usage";

        const sUncat = getSession("w48-uncat-ok", { protocol: "google" });
        sUncat.metadata.cwd = "C:\\Users\\secret_user_99\\Desktop\\notes.txt";
        sUncat.metadata.lastModel = "gemini-4-hydrogen";
        sUncat.stats.requests = 3;
        sUncat.stats.contextTokens = 120_000;

        const list = await buildSessionList();
        const byId = new Map(list.map((x) => [x.id, x]));

        const gem = byId.get("w48-gem-crit");
        assert.ok(gem);
        assert.equal(gem.projectName, "billion-context");
        assert.equal(gem.nativeHeadroom?.cliffTokens, 512_000);
        assert.equal(gem.nativeHeadroom?.tier, "512k");
        assert.equal(gem.nativeHeadroom?.remainingTokens, 40_000);
        assert.equal(gem.nativeHeadroom?.level, "critical");

        const claude = byId.get("w48-claude-warn");
        assert.ok(claude);
        assert.equal(claude.projectName, "alpha-app");
        assert.equal(claude.nativeHeadroom?.cliffTokens, 840_000);
        assert.equal(claude.nativeHeadroom?.tier, "840k");
        assert.equal(claude.nativeHeadroom?.remainingTokens, 190_000);
        assert.equal(claude.nativeHeadroom?.level, "warn");

        const uncat = byId.get("w48-uncat-ok");
        assert.ok(uncat);
        assert.equal(uncat.projectName, undefined, "user Desktop file must fall back to uncategorized");
        assert.equal(uncat.nativeHeadroom?.level, "ok");

        // Verify ZERO username or drive letter leaked in any projectName field
        for (const row of list) {
            const p = row.projectName ?? "";
            assert.ok(!p.includes("secret_user_99"), "username must never appear in projectName");
            assert.ok(!/[A-Za-z]:[\\/]/.test(p), "drive letter must never appear in projectName");
        }

        // Verify server-side search matches by redacted projectName
        const page = await buildSessionPage({ q: "alpha-app", page: 1, pageSize: 20 });
        assert.deepEqual(page.sessions.map((x) => x.id), ["w48-claude-warn"]);

        // Verify session detail exposes identical nativeHeadroom and projectName
        const detail = await buildSessionDetail("w48-gem-crit");
        assert.ok(detail);
        assert.equal(detail.projectName, "billion-context");
        assert.equal(detail.nativeHeadroom?.cliffTokens, 512_000);
        assert.equal(detail.nativeHeadroom?.level, "critical");
        // Also persist a session to disk (no live pool entry) and verify summaryFromRecord extracts both fields
        const diskStore = new SessionStore({ dir, debounceMs: 0, enabled: true });
        const sDisk = getSession("w48-disk-only", { protocol: "google", upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com" });
        sDisk.metadata.cwd = "\\\\wsl.localhost\\Ubuntu\\home\\secret_wsl_user\\repos\\wsl-demo";
        sDisk.metadata.lastModel = "claude-sonnet-4-6";
        sDisk.stats.requests = 5;
        sDisk.stats.contextTokens = 760_000;
        sDisk.stats.lastUsageGradeTokens = 760_000;
        sDisk.stats.lastInputTokensSource = "usage";
        await diskStore.writeNow(sDisk);
        _resetSessionsForTest();
        _resetDiskCacheForTest();
        const diskList = await buildSessionList();
        const diskRow = diskList.find((x) => x.id === "w48-disk-only");
        assert.ok(diskRow, "disk-only session appears in buildSessionList");
        assert.equal(diskRow.live, false);
        assert.equal(diskRow.projectName, "wsl-demo");
        assert.ok(!JSON.stringify(diskRow).includes("secret_wsl_user"), "WSL username never appears in disk summary payload");
        assert.equal(diskRow.nativeHeadroom?.cliffTokens, 840_000);
        assert.equal(diskRow.nativeHeadroom?.level, "critical");
    } finally {
        _resetSessionsForTest();
        _resetDiskCacheForTest();
        if (prevSessionsDir === undefined) delete process.env.BILI_SESSIONS_DIR;
        else process.env.BILI_SESSIONS_DIR = prevSessionsDir;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("Wave 4.8 i18n, CSS, and SSR page: full zh/en translations, light/dark CSS tokens, and group toggle button", () => {
    const wave48Keys = [
        "det.headroom_title",
        "det.headroom_tier_512k",
        "det.headroom_tier_840k",
        "det.headroom_ok",
        "det.headroom_warn",
        "det.headroom_critical",
        "det.headroom_summary",
        "det.headroom_over",
        "det.headroom_hint_ok",
        "det.headroom_hint_warn",
        "det.headroom_hint_critical",
        "det.project",
        "ses.headroom_badge",
        "ses.headroom_over_badge",
        "ses.headroom_tip",
        "ses.group_by_project",
        "ses.group_by_project_tip",
        "ses.project_uncategorized",
        "ses.project_group_count",
        "ses.project_group_max_headroom",
        "ses.project_tag_tip",
    ];
    const varsOf = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const key of wave48Keys) {
        const zhVal = MESSAGES["zh-CN"][key];
        const enVal = translate("en", key);
        const enUsVal = translate("en-US", key);
        assert.ok(typeof zhVal === "string" && zhVal.length > 0, `zh-CN missing ${key}`);
        assert.ok(typeof enVal === "string" && enVal.length > 0 && enVal !== key, `en missing ${key}`);
        assert.equal(enUsVal, enVal, `en-US matches en for ${key}`);
        assert.notEqual(enVal, zhVal, `en translation for ${key} must be localized English`);
        assert.deepEqual(varsOf(enVal), varsOf(zhVal), `placeholders mismatch for ${key}`);
    }
    assert.equal(
        translate("en", "det.headroom_summary", { cur: "460K", cliff: "512K", pct: "89.8", rem: "52K" }),
        "460K / 512K (89.8%) · 52K remaining",
    );

    // Light + dark theme safety: Wave 4.8 rules must use CSS theme vars, never hardcoded white/black backgrounds
    const w48CssIdx = WEB_STYLES.indexOf("/* Wave 4.8:");
    assert.ok(w48CssIdx > 0, "Wave 4.8 CSS section present");
    const w48Css = WEB_STYLES.slice(w48CssIdx);
    assert.ok(!/#(?:fff|ffffff|000|000000)\b/i.test(w48Css), "Wave 4.8 CSS must use theme variables for light+dark parity");
    for (const sel of [".headroom-banner", ".hr-track", ".hr-fill.hr-critical", ".proj-group-row", ".group-toggle.active"]) {
        assert.ok(w48Css.includes(sel), `CSS defines ${sel}`);
    }
    assert.match(w48Css, /\.hr-list-wrap\s*\{[^}]*flex-direction:\s*column/, "list headroom stacks vertically inside fixed-width ctx column");

    const html = renderPage("http://127.0.0.1:8787", "0.0.0-test");
    assert.ok(html.includes('id="ses-group-project"'), "SSR toolbar renders project grouping toggle");
    assert.ok(html.includes('data-i18n="ses.group_by_project"'));
    assert.ok(html.includes('data-i18n-title="ses.group_by_project_tip"'));
    assert.ok(html.includes('<col style="width:48px"><col style="width:80px">'), "ctx column widened to 80px to fit stacked headroom indicator");
});

interface MockEl {
    tagName: string;
    innerHTML: string;
    textContent: string;
    value: string;
    hidden: boolean;
    className: string;
    title: string;
    disabled: boolean;
    style: Record<string, unknown>;
    dataset: Record<string, unknown>;
    attrs: Record<string, string>;
    children: MockEl[];
    firstElementChild: MockEl | null;
    classList: {
        items: Set<string>;
        add(...cls: string[]): void;
        remove(...cls: string[]): void;
        contains(cls: string): boolean;
        toggle(cls: string): void;
    };
    addEventListener(type: string, fn: (ev?: unknown) => void): void;
    removeEventListener(): void;
    dispatch(type: string): Promise<void>;
    appendChild(child: MockEl): MockEl;
    setAttribute(k: string, v: unknown): void;
    getAttribute(k: string): string | null;
    querySelector(selector: string): MockEl | null;
    querySelectorAll(): never[];
    closest(selector: string): MockEl | null;
    getContext(): null;
    remove(): void;
    focus(): void;
    blur(): void;
    select(): void;
    click(): void;
}

function makeMockEl(tag: string): MockEl {
    const listeners = new Map<string, Array<(ev?: unknown) => void>>();
    const classItems = new Set<string>();
    let rawHtml = "";
    const el: MockEl = {
        tagName: tag.toUpperCase(),
        get innerHTML() { return rawHtml; },
        set innerHTML(v: string) {
            rawHtml = String(v);
            if (rawHtml === "") {
                el.children = [];
                el.firstElementChild = null;
            }
        },
        textContent: "",
        value: "",
        hidden: false,
        className: "",
        title: "",
        disabled: false,
        style: {},
        dataset: {},
        attrs: {},
        children: [],
        firstElementChild: null,
        classList: {
            items: classItems,
            add(...cls: string[]) { cls.forEach((c) => classItems.add(c)); },
            remove(...cls: string[]) { cls.forEach((c) => classItems.delete(c)); },
            contains(cls: string) { return classItems.has(cls); },
            toggle(cls: string) { if (classItems.has(cls)) classItems.delete(cls); else classItems.add(cls); },
        },
        addEventListener(type: string, fn: (ev?: unknown) => void) {
            const list = listeners.get(type) ?? [];
            list.push(fn);
            listeners.set(type, list);
        },
        removeEventListener() {},
        async dispatch(type: string) {
            for (const fn of [...(listeners.get(type) ?? [])]) {
                await fn({ preventDefault() {}, stopPropagation() {}, target: el });
            }
        },
        appendChild(child: MockEl) {
            el.children.push(child);
            if (!el.firstElementChild) el.firstElementChild = child;
            const t = child.tagName.toLowerCase();
            const cls = child.className ? ` class="${child.className}"` : "";
            rawHtml += `<${t}${cls}>${child.innerHTML || child.textContent}</${t}>`;
            return child;
        },
        setAttribute(k: string, v: unknown) { el.attrs[k] = String(v); },
        getAttribute(k: string) { return el.attrs[k] ?? null; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        closest() { return null; },
        getContext() { return null; },
        remove() {},
        focus() {},
        blur() {},
        select() {},
        click() { void el.dispatch("click"); },
    };
    return el;
}

test("Wave 4.8 client rendering: headroom bar, collapsible project grouping, subagent tree folding, and strict XSS escaping", async () => {
    const xssProject = `<img src=x onerror=alert(1)>"'&<script>evil()</script>`;
    const nowIso = new Date().toISOString();
    const sessionsPayload = {
        sessions: [
            {
                id: "parent-bc",
                title: "Parent task",
                protocol: "google",
                upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
                clientHint: "antigravity",
                live: true,
                requests: 15,
                contextTokens: 480_000,
                tokensSaved: 50_000,
                inputTokens: 900_000,
                cachedTokens: 800_000,
                outputTokens: 10_000,
                cacheHitPct: 88.9,
                blocks: 2,
                contextWindow: 512_000,
                lastSeen: nowIso,
                projectName: "billion-context",
                nativeHeadroom: computeNativeHeadroom({ currentTokens: 480_000, model: "gemini-4-neon" }),
            },
            {
                id: "child-bc-1",
                parentSessionId: "parent-bc",
                title: "Subagent L1",
                protocol: "google",
                upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
                clientHint: "antigravity",
                live: false,
                requests: 4,
                contextTokens: 80_000,
                tokensSaved: 0,
                inputTokens: 100_000,
                cachedTokens: 70_000,
                outputTokens: 2_000,
                cacheHitPct: 70,
                blocks: 0,
                contextWindow: 512_000,
                lastSeen: nowIso,
                projectName: "billion-context",
                nativeHeadroom: computeNativeHeadroom({ currentTokens: 80_000, model: "gemini-4-neon" }),
            },
            {
                id: "child-bc-2",
                parentSessionId: "child-bc-1",
                title: "Subagent L2",
                protocol: "google",
                upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
                clientHint: "antigravity",
                live: false,
                requests: 6,
                contextTokens: 400_000,
                tokensSaved: 0,
                inputTokens: 420_000,
                cachedTokens: 350_000,
                outputTokens: 3_000,
                cacheHitPct: 83.3,
                blocks: 0,
                contextWindow: 512_000,
                lastSeen: nowIso,
                projectName: "billion-context",
                nativeHeadroom: computeNativeHeadroom({ currentTokens: 400_000, model: "gemini-4-neon" }),
            },
            {
                id: "xss-claude",
                title: "Claude XSS test",
                protocol: "google",
                upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
                clientHint: "antigravity",
                live: true,
                requests: 9,
                contextTokens: 672_000,
                tokensSaved: 10_000,
                inputTokens: 700_000,
                cachedTokens: 600_000,
                outputTokens: 5_000,
                cacheHitPct: 85.7,
                blocks: 1,
                contextWindow: 840_000,
                lastSeen: nowIso,
                projectName: xssProject,
                nativeHeadroom: computeNativeHeadroom({ currentTokens: 672_000, model: "claude-opus-4-6" }),
            },
            {
                id: "uncat-sess",
                title: "No project hint",
                protocol: "google",
                upstreamOrigin: "https://daily-cloudcode-pa.googleapis.com",
                clientHint: "antigravity",
                live: false,
                requests: 2,
                contextTokens: 200_000,
                tokensSaved: 0,
                inputTokens: 200_000,
                cachedTokens: 150_000,
                outputTokens: 1_000,
                cacheHitPct: 75,
                blocks: 0,
                contextWindow: 840_000,
                lastSeen: nowIso,
                nativeHeadroom: computeNativeHeadroom({ currentTokens: 200_000, model: "claude-sonnet-4-6" }),
            },
        ],
        total: 5,
        unfilteredTotal: 5,
        hiddenEmpty: 0,
        protocols: ["google"],
        clients: ["antigravity"],
        page: 1,
        pageSize: 50,
    };

    const byId = new Map<string, MockEl>();
    const getEl = (id: string) => {
        let e = byId.get(id);
        if (!e) {
            e = makeMockEl("div");
            byId.set(id, e);
        }
        return e;
    };
    const storage = new Map<string, string>();
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const loc = { origin: "http://127.0.0.1:8787", pathname: "/", search: "", hash: "#/sessions" };
    const tb = getEl("sessions-body");
    let active: MockEl | null = null;
    let preventScroll = false;
    let poll!: () => Promise<void>;
    // The mini-DOM has no HTML parser. Materialize just the group button
    // and emulate browser blur when the focused row is replaced.
    const appendRow = tb.appendChild.bind(tb);
    tb.appendChild = (row) => {
        const group = row.innerHTML.includes('class="proj-group-toggle"');
        const button = group ? makeMockEl("button") : row.firstElementChild?.children.find(c => c.className === "child-toggle");
        if (button) {
            Object.assign(row, { parentElement: tb });
            row.querySelector = sel => sel === (group ? ".proj-group-toggle" : ".child-toggle") ? button : null;
            button.closest = sel => sel === "tr" ? row : null;
            button.focus = (options?: { preventScroll?: boolean }) => {
                preventScroll = !!options?.preventScroll;
                active = button;
            };
        }
        return appendRow(row);
    };
    const docStub = {
        hidden: false,
        body: makeMockEl("body"),
        get activeElement(): MockEl {
            const row = active?.closest("tr");
            return row && !tb.children.includes(row) ? this.body : active ?? this.body;
        },
        documentElement: makeMockEl("html"),
        getElementById: (id: string) => getEl(id),
        createElement: (tag: string) => {
            const created = makeMockEl(tag);
            if (tag.toLowerCase() === "tr") {
                const tdPlaceholder = makeMockEl("td");
                created.firstElementChild = tdPlaceholder;
            }
            return created;
        },
        createDocumentFragment: () => makeMockEl("fragment"),
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener() {},
        removeEventListener() {},
        execCommand() { return true; },
    };

    const detailById = new Map(
        sessionsPayload.sessions.map((s) => [
            s.id,
            { ...s, blockDetails: [], handoffMd: "", handoffHtml: "", handoffTruncated: false, ledger: null },
        ]),
    );

    const mockFetch = async (url: string) => {
        if (url.includes("/__bili/sessions/")) {
            const rawTail = url.split("/__bili/sessions/")[1]!.split("?")[0]!;
            const id = decodeURIComponent(rawTail.replace(/\/detail$/, ""));
            return new Response(JSON.stringify(detailById.get(id) ?? null), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }
        if (url.includes("/__bili/sessions")) {
            return new Response(JSON.stringify(sessionsPayload), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    };

    const listeners = new Map<string, Array<() => void>>();
    const sandbox: Record<string, unknown> = {
        console,
        setTimeout: (fn: () => void, ms?: number) => { const t = setTimeout(fn, ms); timers.push(t); return t; },
        clearTimeout,
        setInterval: (fn: () => Promise<void>) => { poll = fn; return 0; },
        clearInterval() {},
        fetch: mockFetch,
        AbortController,
        Promise,
        URL,
        URLSearchParams,
        Date,
        Math,
        JSON,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Map,
        Set,
        RegExp,
        Error,
        encodeURIComponent,
        decodeURIComponent,
        document: docStub,
        location: loc,
        navigator: { language: "zh-CN" },
        localStorage: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => { storage.set(k, String(v)); },
            removeItem: (k: string) => { storage.delete(k); },
        },
        addEventListener: (type: string, fn: () => void) => {
            const arr = listeners.get(type) ?? [];
            arr.push(fn);
            listeners.set(type, arr);
        },
        removeEventListener() {},
        getSelection: () => "",
    };
    sandbox.window = sandbox;

    try {
        vm.runInNewContext(WEB_CLIENT, sandbox);

        const waitFor = async (pred: () => boolean) => {
            const deadline = Date.now() + 2000;
            while (Date.now() < deadline && !pred()) await new Promise((r) => setTimeout(r, 10));
            assert.ok(pred(), "timed out waiting for client DOM update");
        };

        await waitFor(() => tb.innerHTML.includes("parent-bc"));
        const parentToggle = () => tb.children.find(row => row.title === "parent-bc")?.querySelector(".child-toggle");
        const flatToggle = parentToggle();
        assert.ok(flatToggle);
        assert.equal(flatToggle.getAttribute("aria-expanded"), "false");
        flatToggle.focus();
        await flatToggle.dispatch("click");
        assert.equal(docStub.activeElement, parentToggle());
        assert.equal(parentToggle()?.getAttribute("aria-expanded"), "true");
        assert.ok(preventScroll);
        await parentToggle()!.dispatch("click");
        assert.equal(docStub.activeElement, parentToggle());
        active = getEl("ses-group-project");

        // 1) Flat mode: list headroom indicator renders & XSS project tag is strictly escaped
        assert.ok(tb.innerHTML.includes("hr-mini-fill hr-critical"), "flat list shows critical headroom mini-bar");
        assert.ok(tb.innerHTML.includes("hr-list-pill hr-critical"), "flat list shows critical headroom remaining pill");
        assert.ok(!tb.innerHTML.includes("<img src=x"), "flat list must not contain unescaped <img> tag");
        assert.ok(!tb.innerHTML.includes("<script>evil()"), "flat list must not contain unescaped <script> tag");
        assert.ok(tb.innerHTML.includes("&lt;img src=x onerror=alert(1)&gt;"), "flat list HTML-escapes crafted projectName");
        assert.ok(!tb.innerHTML.includes("proj-group-row"), "flat mode has no project group headers");

        // 2) Toggle Group by Project ON
        const toggleBtn = getEl("ses-group-project");
        await toggleBtn.dispatch("click");
        assert.equal(toggleBtn.getAttribute("aria-pressed"), "true");
        assert.equal(toggleBtn.classList.contains("active"), true);
        assert.equal(storage.get("bili_ses_group_project"), "1");

        // Group header rows present in order: billion-context, XSS project, Uncategorized last
        const groupRows = tb.children.filter((c) => c.className === "proj-group-row");
        assert.equal(groupRows.length, 3, "renders 3 project group headers");
        assert.equal(groupRows[0]!.getAttribute("data-project-group"), "billion-context");
        assert.equal(groupRows[1]!.getAttribute("data-project-group"), xssProject);
        assert.equal(groupRows[2]!.getAttribute("data-project-group"), "");

        // Group 0 ("billion-context"): 3 total sessions (parent + 2 multi-level subagents), peak critical 93.8%
        assert.ok(groupRows[0]!.innerHTML.includes('colspan="13"'), "group header spans all 13 columns");
        assert.ok(groupRows[0]!.innerHTML.includes("3 个会话"), "group count includes subagent descendants");
        assert.ok(groupRows[0]!.innerHTML.includes("hr-badge hr-critical"), "group shows highest headroom severity");
        assert.ok(groupRows[0]!.innerHTML.includes("93.8%"), "group shows peak headroom utilization %");

        // Group 1 (XSS crafted project): strictly escaped in group header
        assert.ok(!groupRows[1]!.innerHTML.includes("<img src=x"), "group header escapes <img>");
        assert.ok(!groupRows[1]!.innerHTML.includes("<script>evil()"), "group header escapes <script>");
        assert.ok(groupRows[1]!.innerHTML.includes("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;&lt;script&gt;evil()&lt;/script&gt;"));

        // Group 2 (Uncategorized): labeled 未分组
        assert.ok(groupRows[2]!.innerHTML.includes("未分组"));

        // Multi-level subagent tree folding works INSIDE grouped view
        const parentRow = tb.children.find((c) => c.title === "parent-bc");
        assert.ok(parentRow && parentRow.firstElementChild);
        const childToggle = parentRow.firstElementChild.children.find((c) => c.className === "child-toggle");
        assert.ok(childToggle, "parent row inside project group retains .child-toggle button");
        assert.ok(childToggle.textContent.includes("2 子代理"), "subagent toggle counts L1+L2 descendants");
        assert.equal(tb.children.some((c) => c.title === "child-bc-1"), false, "subagent children collapsed initially");

        childToggle.focus();
        await childToggle.dispatch("click");
        assert.equal(docStub.activeElement, parentToggle());
        assert.equal(parentToggle()?.getAttribute("aria-expanded"), "true");
        assert.ok(preventScroll);
        assert.equal(tb.children.some((c) => c.title === "child-bc-1" && c.classList.contains("child-row")), true, "L1 subagent expands inside project group");
        assert.equal(tb.children.some((c) => c.title === "child-bc-2" && c.classList.contains("child-row")), true, "L2 subagent expands inside project group");

        // Collapse ONLY the billion-context project group; other project groups stay visible
        const bcHeader = tb.children.find((c) => c.className === "proj-group-row" && c.getAttribute("data-project-group") === "billion-context");
        assert.ok(bcHeader);
        bcHeader.querySelector(".proj-group-toggle")!.focus();
        await bcHeader.dispatch("click");
        assert.equal(tb.children.some((c) => c.title === "parent-bc"), false, "collapsed project hides its parent row");
        assert.equal(tb.children.some((c) => c.title === "child-bc-1"), false, "collapsed project hides expanded children");
        assert.equal(tb.children.some((c) => c.title === "xss-claude"), true, "other project groups remain expanded");
        assert.equal(tb.children.some((c) => c.title === "uncat-sess"), true, "uncategorized group remains expanded");

        // Re-expand billion-context: parent + previously-expanded children return
        const bcHeaderCollapsed = tb.children.find((c) => c.className === "proj-group-row" && c.getAttribute("data-project-group") === "billion-context");
        assert.ok(bcHeaderCollapsed && bcHeaderCollapsed.innerHTML.includes('aria-expanded="false"'));
        assert.equal(docStub.activeElement, bcHeaderCollapsed.querySelector(".proj-group-toggle"));
        assert.ok(preventScroll);
        await bcHeaderCollapsed.dispatch("click");
        assert.equal(tb.children.some((c) => c.title === "parent-bc"), true, "re-expanding project restores parent");
        assert.equal(tb.children.some((c) => c.title === "child-bc-2"), true, "re-expanding project preserves subagent expansion state");

        // Background refresh must match raw project names, including the empty key,
        // and must not retake focus if the user has moved to search.
        const groupButton = (key: string) => tb.children.find(row =>
            row.getAttribute("data-project-group") === key)?.querySelector(".proj-group-toggle");
        for (const key of [xssProject, ""]) {
            const before = groupButton(key);
            assert.ok(before);
            before.focus();
            await poll();
            assert.notEqual(groupButton(key), before);
            assert.equal(docStub.activeElement, groupButton(key));
            assert.ok(preventScroll);
        }
        const refresh = poll();
        active = getEl("ses-search");
        await refresh;
        assert.equal(docStub.activeElement, getEl("ses-search"));

        // 3) Session Detail headroom progress bar (Gemini 4 512K critical)
        const detailView = getEl("session-detail-view");
        loc.hash = "#/session/parent-bc";
        for (const fn of listeners.get("hashchange") ?? []) fn();
        await waitFor(() => detailView.innerHTML.includes("det-headroom-bar"));
        assert.ok(detailView.innerHTML.includes("headroom-banner hr-critical"), "detail renders critical headroom banner");
        assert.ok(detailView.innerHTML.includes("512K"), "detail shows 512K tier");
        assert.ok(detailView.innerHTML.includes("hr-tick-warn") && detailView.innerHTML.includes("hr-tick-crit"), "detail renders 75%/90% threshold ticks");
        assert.ok(detailView.innerHTML.includes("billion-context"), "detail identity shows redacted project name");

        // 4) Session Detail headroom progress bar (Claude 840K warn + XSS-escaped projectName)
        loc.hash = "#/session/xss-claude";
        for (const fn of listeners.get("hashchange") ?? []) fn();
        await waitFor(() => detailView.innerHTML.includes("840K"));
        assert.ok(detailView.innerHTML.includes("headroom-banner hr-warn"), "Claude detail renders warn headroom banner");
        assert.ok(!detailView.innerHTML.includes("<img src=x"), "detail escapes <img> in projectName");
        assert.ok(!detailView.innerHTML.includes("<script>evil()"), "detail escapes <script> in projectName");
        assert.ok(detailView.innerHTML.includes("&lt;img src=x onerror=alert(1)&gt;"));
    } finally {
        timers.forEach(clearTimeout);
    }
});
