import { MOTION } from "./motion.js";
// A host can pin data-theme independently of the OS. Keep a single declaration
// set for both dark paths, including native fields, scrollbars and popups.
const dark = String.raw`
    color-scheme: dark;
    --bg: #101216;
    --bg-elev: #191c22;
    --bg-muted: #22262e;
    --border: #343943;
    --control-stroke: #7d8999;
    --text: #f1f4f8;
    --text-muted: #bdc6d4;
    --text-faint: #a0acbe;
    --accent: #6baeff;
    --on-accent: #081520;
    --accent-soft: rgba(107, 174, 255, 0.12);
    --green: #46c661;
    --green-soft: rgba(70, 198, 97, 0.10);
    --amber: #e5ac40;
    --amber-soft: rgba(229, 172, 64, 0.10);
    --red: #ff8077;
    --red-soft: rgba(255, 128, 119, 0.09);
    --purple: #ccaaff;
    --chart-growth: #68d8d2;
    --chart-provider: #ffa67a;
    --hl-key: #86caff;
    --hl-str: #b4dafe;
    --hl-bool: #ffb875;
    --tm-base-fill: var(--bg-elev);
    --tm-t1-fill: #18283d;
    --tm-t2-fill: #282439;
    --tm-t3-fill: #302818;
    --tm-tn-fill: var(--bg-muted);
    --shadow: 0 8px 24px rgba(0, 0, 0, 0.26);
    --material: rgba(25, 28, 34, 0.92);
    --sun: block;
    --moon: none;`;

export const WEB_THEME = String.raw`
:root {
    color-scheme: light dark;
    --bg: #f5f6f8;
    --bg-elev: #ffffff;
    --bg-muted: #eef1f5;
    --border: #dfe3e9;
    --control-stroke: #758293;
    --text: #191d23;
    --text-muted: #45505e;
    --text-faint: #566374;
    --accent: #065ea9;
    --on-accent: #ffffff;
    --accent-soft: rgba(6, 94, 169, 0.08);
    --green: #196b31;
    --green-soft: rgba(25, 107, 49, 0.08);
    --amber: #845500;
    --amber-soft: rgba(132, 85, 0, 0.08);
    --red: #b92533;
    --red-soft: rgba(185, 37, 51, 0.07);
    --purple: #6845aa;
    --chart-growth: #0f7078;
    --chart-provider: #9b4327;
    --hl-key: #0550ae;
    --hl-str: #0a3069;
    --hl-bool: #953800;
    --tm-base-fill: var(--bg-elev);
    --tm-t1-fill: #eff6ff;
    --tm-t2-fill: #f4f1fb;
    --tm-t3-fill: #fff8ea;
    --tm-tn-fill: var(--bg-muted);
    --shadow: 0 8px 24px rgba(0, 0, 0, 0.10);
    --sun: none;
    --moon: block;

    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
    --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
    --size-title: 22px;
    --size-heading: 17px;
    --size-body: 14px;
    --size-table: 13px;
    --size-caption: 12px;
    --leading-title: 28px;
    --leading-heading: 24px;
    --leading-body: 22px;
    --leading-table: 20px;
    --leading-caption: 18px;
    --regular: 400;
    --medium: 500;
    --semibold: 600;
    --bold: 650;

    --space-1: 4px;
    --space-2: 8px;
    --space-3: 12px;
    --space-4: 16px;
    --space-6: 24px;
    --space-8: 32px;
    --radius-xs: 4px;
    --radius-control: 8px;
    --radius-group: 12px;
    --radius: 16px;
    --pill: 999px;
    --hit-size: 28px;
    --gutter: var(--space-6);
    --max-width: 1280px;
    --bar-height: 64px;
    --motion-press: ${MOTION.press}ms;
    --motion-release: ${MOTION.release}ms;
    --motion-select: ${MOTION.select}ms;
    --motion-enter: ${MOTION.enter}ms;
    --motion-exit: ${MOTION.exit}ms;
    --motion-spin: ${MOTION.spin}ms;
    --ease-settle: cubic-bezier(.2, .8, .2, 1);
    --ease-leave: cubic-bezier(.4, 0, 1, 1);
    --material: rgba(255, 255, 255, 0.90);
    --blur: saturate(160%) blur(16px);
    scroll-padding-top: calc(var(--bar-height) + var(--space-3));
}
@supports (transition-timing-function: linear(0, 1)) {
    :root { --ease-settle: linear(0, .26 12%, .59 28%, .82 46%, .95 70%, 1); }
}
@media (prefers-color-scheme: dark) {
    :root:not([data-theme]) {${dark}
    }
}
:root[data-theme="dark"] {${dark}
}
:root[data-theme="light"] { color-scheme: light; }

/* The frame supplies its canvas. Resolve optional host colors against the
   inherited dashboard palette, keeping text and dense surfaces opaque. */
body {
    --canvas: var(--color-bg, var(--bg));
    --surface: var(--color-surface, var(--bg-elev));
    --inset: var(--color-inset, var(--bg-muted));
    --ink: var(--color-text, var(--text));
    --secondary: var(--color-text-secondary, var(--text-muted));
    --muted: var(--color-text-muted, var(--text-faint));
    --separator: var(--color-border, var(--border));
    --border-soft: var(--separator);
    --action: var(--color-accent, var(--accent));
    --action-ink: var(--color-on-accent, var(--on-accent));
    --stroke: var(--color-control-stroke, var(--control-stroke));
    --hl-k: var(--red);
    --hl-c: var(--muted);
    --hl-add: var(--green);
    --hl-del: var(--red);
    --hl-hunk: var(--purple);
    --hc-user: var(--green);
    --hc-assistant: var(--action);
    --hc-tool: var(--amber);
}
@media (max-width: 720px), (pointer: coarse) {
    :root { --hit-size: 44px; }
}
@media (max-width: 760px) {
    :root { --gutter: var(--space-4); --bar-height: 104px; }
}
`;
