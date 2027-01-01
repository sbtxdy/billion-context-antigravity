import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../src/web/page.ts";
import { WEB_STYLES } from "../src/web/styles.ts";

test("session tables leave room for a title and size the single empty row to the viewport", () => {
    const html = renderPage("http://127.0.0.1:8787", "test");
    const tables = [...html.matchAll(/class="twrap twide"><table class="data"><colgroup>(.*?)<\/colgroup>/g)];
    assert.equal(tables.length, 2);
    const minimum = Number(WEB_STYLES.match(/\.twide table\.data \{\s*min-width:\s*(\d+)px/)?.[1]);
    for (const [, group] of tables) {
        const fixed = [...group.matchAll(/width:(\d+)px/g)].reduce((n, m) => n + Number(m[1]), 0);
        assert.ok(minimum - fixed >= 180, "fixed tracks must not collapse the title column at 800px");
    }
    // Empty messages span every column. A single collapsed project group does too.
    assert.match(WEB_STYLES, /:has\([^{}]*td\[colspan="13"\]:not\(\.proj-group-cell\)[^{}]*\{[^{}]*min-width:\s*0/);
});

function color(value: string): number[] {
    if (/^#[\da-f]{6}$/i.test(value)) return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16));
    assert.match(value, /^rgba\(/);
    return value.slice(5, -1).split(",").map(Number);
}

function contrast(fg: string, bg: string, tint?: string) {
    const overlay = tint ? color(tint) : undefined;
    const surface = color(bg).map((channel, i) => overlay ? channel + (overlay[i] - channel) * overlay[3] : channel);
    const luminance = (rgb: number[]) => rgb.reduce((sum, v, i) => {
        const c = v / 255;
        return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    }, 0);
    const a = luminance(color(fg)), b = luminance(surface);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test("session identifiers, navigation and status labels stay readable on both palettes", () => {
    const palettes = [...WEB_STYLES.matchAll(/:root(?:\[data-theme="dark"\]|:not\(\[data-theme\]\))? \{([^{}]+)\}/g)]
        .map(([, block]) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key, value])))
        .filter((vars) => vars["bg-elev"]);
    assert.equal(palettes.length, 3, "default, OS dark and pinned dark");
    assert.deepEqual(palettes[1], palettes[2], "pinning the OS dark theme must not change its colors");
    for (const palette of palettes) {
        assert.ok(contrast(palette["on-accent"], palette.accent) >= 4.5, "primary action label");
        for (const surface of ["bg", "bg-elev", "bg-muted"]) {
            assert.ok(contrast(palette["control-stroke"], palette[surface]) >= 3, "field boundary on " + surface);
            for (const name of ["text", "text-muted", "text-faint", "accent", "green", "amber", "red"]) {
                const ratio = contrast(palette[name], palette[surface], palette[name + "-soft"]);
                assert.ok(ratio >= 4.5, name + " against " + surface + " in " + palette.bg + " = " + ratio);
            }
        }
    }
});

test("collapsed usage details keep all ten totals and the price caveat in view", () => {
    const html = renderPage("http://127.0.0.1:8787", "test");
    const panel = html.match(/<section class="summary-panel"[^>]*>([\s\S]*?)<\/section>/)?.[1];
    assert.ok(panel);
    const details = panel.match(/<details\b[^>]*>([\s\S]*?)<\/details>/);
    assert.ok(details);
    const visible = panel.replace(details[0], "");
    assert.equal(visible.match(/class="stat"/g)?.length, 10);
    assert.match(visible, /data-i18n="common\.price_est_note"/);
    assert.equal(details[1].match(/<dd id="st-/g)?.length, 8);
});

test("keyboard focus, touch targets and motion preferences cover the dashboard controls", () => {
    assert.match(WEB_STYLES, /body \{[^{}]*font-variant-numeric:\s*tabular-nums/);
    assert.match(WEB_STYLES, /--hit-size:\s*28px/);
    assert.match(WEB_STYLES, /@media [^{]*\(pointer: coarse\)[^{]*\{\s*:root\s*\{\s*--hit-size:\s*44px/);
    assert.match(WEB_STYLES, /min-height:\s*var\(--hit-size\)/);
    assert.match(WEB_STYLES, /:focus-visible\s*\{[^{}]*outline:\s*2px solid/);
    assert.match(WEB_STYLES, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.spin[^}]*animation:\s*none/);
    const reduce = WEB_STYLES.indexOf("@media (prefers-reduced-motion: reduce)");
    assert.doesNotMatch(WEB_STYLES.slice(reduce), /\.hr-fill\s*\{[^{}]*transition:\s*width\b/, "the default headroom transition must not override reduced motion");
    assert.match(WEB_STYLES.slice(reduce), /\.bar-fill,\s*\.hr-fill\s*\{[^}]*transition:\s*none/);
    assert.match(WEB_STYLES, /@media \(forced-colors: active\)/);
});
