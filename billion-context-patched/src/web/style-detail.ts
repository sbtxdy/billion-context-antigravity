export const DETAIL_STYLES = String.raw`
/* Session detail, reports and charts */
#session-detail-view > a.btn { border: none; color: var(--action); background: none; padding-inline: 0; margin-bottom: var(--space-2); }
#session-detail-view > a.btn:hover { text-decoration: underline; }
.identity .kv { grid-template-columns: 140px minmax(0,1fr) 140px minmax(0,1fr); }
.identity .kv .v:nth-child(2) { grid-column: 2 / -1; }
@media (max-width: 940px) {
    .identity .kv { grid-template-columns: minmax(88px,26%) minmax(0,1fr); }
}
@media (max-width: 440px) {
    .identity .kv .v { margin-block: 0 var(--space-1); }
}
.report-actions { justify-content: flex-end; margin-block: var(--space-3); }
.handoff-actions, .cache-actions { margin-bottom: var(--space-3); }
.cache-actions { justify-content: flex-end; }
@media (max-width: 600px) {
    .report-actions { justify-content: flex-start; }
    .report-actions .small { flex-basis: 100%; }
    .report-actions .btn { flex: auto; }
}
.section-label { font-weight: var(--semibold); font-size: var(--size-body); line-height: var(--leading-body); margin: var(--space-4) 0 var(--space-2); }
.section-label:first-child { margin-top: 0; }
.bar-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-top: var(--space-3); }
.bar-track { flex: 1; min-width: 80px; height: var(--space-2); border-radius: var(--radius-xs); background: var(--inset); overflow: hidden; }
.bar-fill { height: 100%; background: var(--action); border-radius: var(--radius-xs); }
.bar-fill.good { background: var(--green); }
.bar-fill.warn { background: var(--amber); }
.bar-fill.bad, .bar-fill.danger { background: var(--red); }
.chart-wrap { position: relative; width: 100%; }
.chart-wrap svg { display: block; width: 100%; height: auto; }
.chart-empty { text-align: center; padding: var(--space-6); color: var(--secondary); }
#traj-chart, #hit-chart, #rec-chart { cursor: crosshair; user-select: none; }
.chart-status { display: flex; gap: var(--space-2); align-items: center; margin-bottom: var(--space-2); }
.chart-status > .btn { flex: none; }
.chart-brush { position: absolute; left: 0; overflow: hidden; pointer-events: none; background: var(--accent-soft); }
.chart-brush > span { position: absolute; inset: 0; border-left: 1px solid var(--action); }
.block-note { padding-block: var(--space-2); }
.block-note.child { margin-left: var(--space-6); }
.event-body { padding: var(--space-3) var(--space-4); }

/* These SVG presentation attributes belong to the standalone chart format.
   Map them to screen inks here so dots, lines and legends follow the same palette. */
.chart-wrap [fill="var(--text-muted)"] { fill: var(--secondary); }
.chart-wrap [fill="var(--text-faint)"] { fill: var(--muted); }
.chart-wrap [fill="var(--accent)"] { fill: var(--action); }
.chart-wrap [stroke="var(--accent)"] { stroke: var(--action); }
.chart-wrap [stroke="var(--border)"] { stroke: var(--separator); }
.chart-wrap [stroke^="#"] { stroke: currentColor; }
.chart-wrap [fill^="#"] { fill: currentColor; }
.chart-wrap [fill="#ffffff"] { fill: var(--surface); }
.chart-wrap [stroke="#d0d7de"] { stroke: var(--separator); }
.chart-wrap [stroke="#eaeef2"] { stroke: var(--separator); }
.chart-wrap :is([fill="#0969da"], [stroke="#0969da"]),
.series-input, .series-ci, .series-active, .series-assistant { color: var(--action); }
.chart-wrap :is([fill="#cf222e"], [stroke="#cf222e"]),
.series-fold, .series-window, .series-seam, .series-bad, .series-media { color: var(--red); }
.chart-wrap :is([fill="#1a7f37"], [stroke="#1a7f37"], [fill="#2da44e"], [stroke="#2da44e"]),
.series-pt, .series-good, .series-user { color: var(--green); }
.chart-wrap :is([fill="#bf8700"], [stroke="#bf8700"]),
.series-comp, .series-warn, .series-thinking { color: var(--amber); }
.chart-wrap :is([fill="#f0883e"], [stroke="#f0883e"], [fill="#d29922"], [fill="#9a6700"]),
.series-ps, .series-nudge, .series-tool { color: var(--chart-provider); }
.chart-wrap :is([fill="#57606a"], [stroke="#57606a"]),
.series-rw, .series-point { color: var(--ink); }
.chart-wrap :is([fill="#6e7681"], [stroke="#6e7681"], [fill="#6e7781"], [stroke="#6e7781"], [fill="#8b949e"], [stroke="#8b949e"]),
.series-cold, .series-baseline { color: var(--secondary); }
.chart-wrap :is([fill="#9aa1a8"], [stroke="#9aa1a8"]), .series-rest { color: var(--muted); }
.chart-wrap [stroke="#8250df"], .series-cumulative, .series-unattributed, .series-system { color: var(--purple); }
.chart-wrap :is([fill="#1b7c83"], [stroke="#1b7c83"]), .series-growth, .series-file { color: var(--chart-growth); }
.chart-summary { color: var(--secondary); font-size: var(--size-caption); margin-bottom: var(--space-1); }
.chart-legend, .legend-group { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2) var(--space-4); }
.chart-legend { color: var(--secondary); font-size: var(--size-caption); margin-top: var(--space-2); }
.legend-group { gap: var(--space-2); padding: var(--space-1) var(--space-2); border: 1px solid var(--separator); border-radius: var(--radius-xs); }
.chart-legend .dot { display: inline-block; width: 10px; height: 10px; background: currentColor; margin-right: var(--space-1); border-radius: var(--radius-xs); }
.chart-legend .series-cached { background: var(--accent-soft); border: 1px solid var(--action); }
.chart-legend .series-baseline { background: var(--inset); border: 1px dashed currentColor; }
.chart-legend .dot:is(.dashed, .solid) { height: 0; width: var(--space-4); border-radius: 0; border-top: 2px dashed; vertical-align: middle; }
.chart-legend .dot.solid { border-top: 3px solid; }
#ctx-composition { margin-top: var(--space-3); }
.composition-track { display: flex; height: var(--space-2); margin-top: var(--space-1); border-radius: var(--radius-xs); overflow: hidden; background: var(--inset); }
.composition-track > span { background: currentColor; }
@media (forced-colors: active) {
    .chart-legend .dot, .composition-track > span { outline: 1px solid CanvasText; }
    .chart-legend .dot:is(.dashed, .solid) { outline: none; }
    .chart-wrap svg [fill="#ffffff"] { fill: Canvas; }
    .chart-wrap svg [stroke="#d0d7de"], .chart-wrap svg [stroke="#eaeef2"] { stroke: GrayText; }
}

/* Horizontal scroll belongs outside the measured brush surface. */
.chart-scroll { overflow-x: auto; }
.chart-scroll > .chart-wrap:has(svg) { min-inline-size: 960px; overflow: visible; }
/* Make room below the rotated sequence numbers for the two timestamps. */
.chart-wrap:has(> .chart-svg) { margin-bottom: calc(3 * var(--space-4)); }
.chart-wrap > .chart-svg { overflow: visible; }
.chart-svg text[transform] { translate: 0 var(--space-2); }
.chart-svg text[fill="var(--text-faint)"] { translate: 0 calc(2 * var(--space-4)); }
.chart-wrap text { font-size: var(--size-caption); font-variant-numeric: tabular-nums; paint-order: stroke; stroke: var(--surface); stroke-width: 2px; stroke-linejoin: round; }

.block-item .body.md p, .bd-panel .body.md p { margin: var(--space-2) 0; }
.block-item .body.md h2, .bd-panel .body.md h2, .block-item .body.md h3, .bd-panel .body.md h3, .block-item .body.md h4, .bd-panel .body.md h4 { margin: var(--space-3) 0 var(--space-2); line-height: 1.35; color: var(--ink); }
.block-item .body.md h2, .bd-panel .body.md h2 { font-size: var(--size-body); } .block-item .body.md h3, .bd-panel .body.md h3 { font-size: var(--size-table); } .block-item .body.md h4, .bd-panel .body.md h4 { font-size: var(--size-table); }
.block-item .body.md ul, .bd-panel .body.md ul, .block-item .body.md ol, .bd-panel .body.md ol { margin: var(--space-2) 0; padding-left: var(--space-6); }
.block-item .body.md li, .bd-panel .body.md li { margin: var(--space-1) 0; }
.block-item .body.md pre, .bd-panel .body.md pre { background: var(--inset); border: 1px solid var(--separator); border-radius: var(--radius-control); padding: var(--space-2); overflow-x: auto; font-size: var(--size-caption); white-space: pre; max-height: 320px; }
.block-item .body.md code, .bd-panel .body.md code { font-family: var(--mono); font-size: var(--size-table); background: var(--inset); padding: 1px var(--space-1); border-radius: var(--radius-xs); }
.block-item .body.md pre code, .bd-panel .body.md pre code { background: none; padding: 0; }
.block-item .body.md blockquote, .bd-panel .body.md blockquote { margin: var(--space-2) 0; padding: var(--space-1) var(--space-2); border-left: 3px solid var(--separator); background: var(--inset); border-radius: 0 var(--radius-control) var(--radius-control) 0; }
.block-item .body.md hr, .bd-panel .body.md hr { border: none; border-top: 1px solid var(--separator); margin: var(--space-2) 0; }
.block-item .body.md strong, .bd-panel .body.md strong { color: var(--ink); }

/* #3917: detail-page panes + compression tree */
.det-tabs { display: flex; overflow-x: auto; gap: var(--space-1); margin: var(--space-4) 0 0; border-bottom: 1px solid var(--separator); }
.det-tab { flex: none; background: none; border: none; border-bottom: 2px solid transparent; padding: var(--space-2) var(--space-3); font-size: var(--size-table); font-weight: var(--semibold); color: var(--secondary); cursor: pointer; }
.det-tab:hover { color: var(--ink); }
.det-tab.active { color: var(--action); }
.det-tab .hint { font-weight: var(--regular); }
.det-pane { margin-top: var(--space-4); }
.tree-stats { display: flex; gap: var(--space-4); flex-wrap: wrap; padding: var(--space-1) 0 var(--space-2); color: var(--secondary); }
.tree-actions { display: flex; gap: var(--space-2); margin: 0 0 var(--space-2); flex-wrap: wrap; }
/* #3917: list ⇄ graph switch for the compression pane, plus the graph itself
   (layered block boxes on a light canvas, tier-tinted borders). */
.tree-modes { display: flex; flex-wrap: wrap; gap: var(--space-2); margin: 0 0 var(--space-2); align-items: center; }
.tree-modes .hint { flex: 1 1 240px; font-size: var(--size-caption); color: var(--secondary); }
.tree-mode { color: var(--secondary); }
.g-svg { display: block; max-width: 100%; height: auto; }
/* #4173 review: the live map flows WITH the page — no inner scroll box, so a
   long session reads as one continuous document (drawing on top, list below).
   The drawing keeps full-size fonts unless it is the compact map. */
.tm-view { position: relative; }
/* zoom resizes .tm-inner; the browser scales the svg uniformly to fill it. */
.tm-inner { position: relative; margin: 0 auto; }
.g-edge { stroke: var(--action); stroke-width: 1.6; opacity: .5; }
.g-node { cursor: pointer; }
.g-node rect { fill: var(--tm-base-fill); stroke: var(--separator); stroke-width: 1.4; }
.g-node.tier-1 rect { stroke: var(--action); fill: var(--tm-t1-fill); }
.g-node.tier-2 rect { stroke: var(--purple); fill: var(--tm-t2-fill); }
.g-node.tier-3 rect { stroke: var(--amber); fill: var(--tm-t3-fill); }
.g-node.tier-n rect { stroke: var(--muted); fill: var(--tm-tn-fill); }
.g-node.inactive rect { stroke: var(--separator); fill: var(--inset); stroke-dasharray: 4 3; }
.g-node.inactive text { fill: var(--secondary); }
.g-node:hover rect { stroke-width: 2.4; }
.g-id, .g-meta { font-family: var(--mono); font-size: var(--size-caption); }
.g-id { font-weight: var(--semibold); fill: var(--ink); }
.g-meta { fill: var(--secondary); }
.blk-sum.clamp { display: -webkit-box; -webkit-line-clamp: 5; -webkit-box-orient: vertical; overflow: hidden; }
.blk-sum-toggle { margin-top: var(--space-2); }
.blk-content-meta { color: var(--secondary); margin-bottom: var(--space-2); }
.blk-msgs { list-style: none; margin: 0 var(--space-4) var(--space-2) 70px; padding: 0; border-left: 1px dashed var(--separator); }
.blk-msgs li { margin: 0; }
.msg-row { display: flex; align-items: center; gap: var(--space-2); width: 100%; text-align: left; background: none; border: 0; border-radius: var(--radius-control); padding: var(--space-1) var(--space-2); cursor: pointer; color: var(--secondary); font: inherit; }
.msg-row:hover { background: var(--inset); color: var(--ink); }
.msg-row.missing { cursor: default; color: var(--muted); }
.msg-row.missing:hover { background: none; color: var(--secondary); }
.msg-row .mref { color: var(--ink); font-size: var(--size-caption); flex: none; }
.msg-row .mprev { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; font-size: var(--size-caption); }
.msg-row .badge { flex: none; }
.blk-msgs .msg-body { margin: 0 var(--space-2) var(--space-2) var(--space-2); }
.blk-msgs .msg-body .blk-content-pre { max-height: 320px; }
.blk-content-pre { background: var(--inset); border: 1px solid var(--separator); border-radius: var(--radius-control); padding: var(--space-2) var(--space-3); overflow: auto; max-height: 420px; white-space: pre-wrap; word-break: break-word; }
.blk-content-bar { display: flex; gap: var(--space-2); align-items: center; flex-wrap: wrap; padding-top: var(--space-1); }
.blk-content { margin-bottom: var(--space-3); }
.warn-text { color: var(--amber); }

/* #4608: master-detail compression pane — the collapsible tree (default)
   or the classic folded-block list on the left; in tree mode the
   selected block rides the sticky right pane. */
.fd-grid { display: grid; grid-template-columns: minmax(0, 1fr) 380px; gap: var(--space-3); align-items: start; margin-top: var(--space-1); }
@media (max-width: 1180px) { .fd-grid { grid-template-columns: 1fr; } }
.fd-grid.list-mode { grid-template-columns: minmax(0, 1fr); }
.fd-left { border: 1px solid var(--separator); border-radius: var(--radius-group); background: var(--surface); overflow: auto; max-height: calc(100vh - 240px); padding: var(--space-2); }
.g-node.fsel rect { stroke: var(--action); stroke-width: 2.6; }
.g-topic { font-size: var(--size-caption); font-weight: var(--semibold); fill: var(--ink); }
.tchip { cursor: pointer; }
.tchip rect { fill: var(--inset); stroke: var(--separator); }
.tchip:hover rect { stroke: var(--action); }
.tchip text { font-size: var(--size-caption); font-weight: var(--bold); fill: var(--secondary); text-anchor: middle; }
/* Stable hover card for the collapsible tree — the native SVG <title> tooltip
   dies the instant any repaint (expand/collapse, Esc, the #4173 live tick)
   swaps the drawing under a stationary cursor, so the tree draws its own
   card (pointer-events: none so it never steals the pointer it tracks). */
#tree-graph { position: relative; }
.g-tip { position: absolute; z-index: 30; max-width: min(100%, 340px); pointer-events: none; background: var(--surface); border: 1px solid var(--separator); border-radius: var(--radius-control); box-shadow: var(--shadow); padding: var(--space-2); line-height: 1.45; font-size: var(--size-caption); }
.g-tip .gt-id { font-family: var(--mono); font-size: var(--size-caption); font-weight: var(--semibold); color: var(--action); }
.g-tip .gt-topic { color: var(--ink); }
.g-tip .gt-meta { color: var(--secondary); font-size: var(--size-caption); margin-top: var(--space-1); }
.fd-side { min-width: 0; }
.bd-card { border: 1px solid var(--separator); border-radius: var(--radius-group); position: sticky; top: calc(var(--bar-height) + var(--space-2)); max-height: calc(100vh - 240px); overflow-y: auto; }
.bd-panel { padding-bottom: var(--space-3); }
.bd-panel .bd-head { display: flex; align-items: center; gap: var(--space-2); margin-top: var(--space-2); }
.bd-panel .bd-head .mono { color: var(--muted); font-size: var(--size-caption); }
.bd-panel .topic { font-weight: var(--semibold); font-size: var(--size-body); margin: var(--space-2) 0 var(--space-1); color: var(--ink); }
.bd-panel .meta { color: var(--secondary); font-size: var(--size-caption); margin-bottom: var(--space-1); }
.bd-panel .body.md { white-space: normal; font-size: var(--size-table); color: var(--secondary); }
.bd-panel .blk-msgs { margin-left: var(--space-4); }
.handoff { min-width: 0; font-size: var(--size-body); line-height: var(--leading-body); }
.handoff h1, .handoff h2, .handoff h3, .handoff h4 { margin: var(--space-4) 0 var(--space-2); line-height: 1.3; }
.handoff h1 { font-size: var(--size-heading); } .handoff h2 { font-size: var(--size-heading); } .handoff h3 { font-size: var(--size-body); }
.handoff p { margin: var(--space-2) 0; }
.handoff pre { max-height: 340px; background: var(--inset); border: 1px solid var(--separator); border-radius: var(--radius-control); padding: var(--space-2) var(--space-3); overflow-x: auto; font-size: var(--size-caption); }
.handoff code { font-family: var(--mono); font-size: var(--size-table); background: var(--inset); padding: 1px var(--space-1); border-radius: var(--radius-xs); }
.handoff pre code { background: none; padding: 0; }
.handoff ul, .handoff ol { margin: var(--space-2) 0; padding-left: var(--space-6); }
.handoff li { margin: var(--space-1) 0; }
.handoff li input[type="checkbox"] { margin: 0 var(--space-2) 0 0; vertical-align: 1px; }
.handoff blockquote { margin: var(--space-2) 0; padding: var(--space-2) var(--space-3); border-left: 3px solid var(--separator); color: var(--secondary); background: var(--inset); border-radius: 0 var(--radius-control) var(--radius-control) 0; }
.handoff hr { border: none; border-top: 1px solid var(--separator); margin: var(--space-4) 0; }
/* #1426: message-role dividers in the handoff doc (### user / assistant / tool) */
.handoff h3.msg-role { display: flex; align-items: center; gap: var(--space-2); font-size: var(--size-caption); font-weight: var(--bold); letter-spacing: .4px; text-transform: uppercase; margin: var(--space-6) 0 var(--space-1); padding-top: var(--space-3); border-top: 1px solid var(--separator); }
.handoff h3.msg-role::before { content: ""; width: 9px; height: 9px; border-radius: 50%; background: var(--action); flex: none; }
.handoff h3.msg-role.user::before { background: var(--green); }
.handoff h3.msg-role.tool::before { background: var(--amber); }
.handoff a { color: var(--action); }

/* Client-rendered handoffs and server fallback use the same role and code colors. */
.hdoc-title { font-weight: var(--bold); font-size: var(--size-body); margin-bottom: var(--space-2); }
.hdoc-meta-row { font-size: var(--size-caption); color: var(--secondary); line-height: 1.7; word-break: break-word; }
.hdoc-meta-k { color: var(--muted); margin-right: var(--space-2); font-family: var(--mono); font-size: var(--size-caption); }
.hdoc-sub { font-size: var(--size-table); font-weight: var(--semibold); color: var(--secondary); margin: var(--space-3) 0 var(--space-2); }
.handoff .hblock { margin-bottom: var(--space-2); }
.handoff .hblock-head { display: flex; align-items: baseline; gap: var(--space-2); padding: var(--space-2); background: var(--inset); border-bottom: 1px solid var(--separator); }
.handoff .hblock-id { font-family: var(--mono); font-size: var(--size-caption); font-weight: var(--semibold); color: var(--action); white-space: nowrap; }
.handoff .hblock-topic { min-width: 0; color: var(--secondary); font-size: var(--size-caption); }
.handoff .hblock-tier { padding: var(--space-1) var(--space-3) 0; font-size: var(--size-caption); color: var(--muted); font-family: var(--mono); }
.handoff .hblock-body { padding: var(--space-2) var(--space-3) var(--space-2); font-size: var(--size-table); }
.handoff .hblock-body > :first-child { margin-top: 0; }
.handoff .hblock-body > :last-child { margin-bottom: 0; }
.handoff .hc-section-pro { margin: 0 0 var(--space-2); color: var(--secondary); }
.hdoc-meta, .hcard { padding-block: var(--space-2); border-bottom: 1px solid var(--separator); }

.hc-head { padding-top: var(--space-2); }
.hc-badge { display: inline-flex; align-items: center; gap: var(--space-1); font-size: var(--size-caption); font-weight: var(--bold); letter-spacing: .3px; padding: var(--space-1) var(--space-2); border-radius: var(--pill); }
.hc-badge-user { background: var(--green-soft); color: var(--hc-user); }
.hc-badge-assistant { background: var(--accent-soft); color: var(--hc-assistant); }
.hc-badge-tool { background: var(--amber-soft); color: var(--hc-tool); }
.hc-body { padding-block: var(--space-1) var(--space-2); }
.hc-out { word-break: break-word; }
.hc-out > :first-child { margin-top: var(--space-1); }
.hc-out > :last-child { margin-bottom: var(--space-1); }
/* thinking cells — collapsed by default, reasoning would otherwise swamp the doc */
.hc-think { margin: var(--space-2) 0; border: 1px solid var(--separator); border-left: 3px solid var(--purple); border-radius: 0 var(--radius-control) var(--radius-control) 0; background: var(--surface); }
.hc-think summary { cursor: pointer; padding: var(--space-2) var(--space-3); font-size: var(--size-table); color: var(--secondary); font-weight: var(--semibold); }
.hc-think-body { padding: var(--space-1) var(--space-3) var(--space-2); font-size: var(--size-table); line-height: var(--leading-table); color: var(--secondary); word-break: break-word; }
/* tool input/output cards */
.hc-tool { margin: var(--space-2) 0; border: 1px solid var(--separator); border-radius: var(--radius-control); background: var(--surface); overflow: hidden; }
.hc-tool-sum { cursor: pointer; display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-1); padding: var(--space-2); font-size: var(--size-caption); }
.hc-tool-sum:hover { background: var(--inset); }
.hc-res { color: var(--muted); margin-left: var(--space-2); }
.hc-tool-body { border-top: 1px solid var(--separator); padding: var(--space-2); }
.hc-io-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); margin-bottom: var(--space-2); }
.hc-io-label { font-size: var(--size-caption); font-weight: var(--bold); letter-spacing: .4px; text-transform: uppercase; color: var(--muted); font-family: var(--mono); }
.hc-copy { flex: none; }
pre.hc-io { margin: 0; padding: var(--space-2); background: var(--inset); border-radius: var(--radius-control); font-size: var(--size-caption); line-height: var(--leading-caption); max-height: 320px; overflow: auto; }
pre.hc-io code { white-space: pre; word-break: normal; }
/* syntax-highlight tokens — web/mdrender.ts's hand-rolled scanners emit
   these classes; colors track the highlight.js github / github-dark palette. */
.handoff .hl-key, .handoff .hl-num { color: var(--hl-key); }
.handoff .hl-str { color: var(--hl-str); }
.handoff .hl-bool { color: var(--hl-bool); }
.handoff .hl-k { color: var(--hl-k); font-weight: var(--semibold); }
.handoff .hl-c { color: var(--hl-c); font-style: italic; }
.handoff .hl-add { color: var(--hl-add); }
.handoff .hl-del { color: var(--hl-del); }
.handoff .hl-hunk { color: var(--hl-hunk); font-weight: var(--semibold); }
/* tool name chips (kept from #1426 — reused by the new tool cards) */
.tool-chip { display: inline-flex; align-items: center; padding: 1px var(--space-2); border-radius: var(--pill); font-size: var(--size-caption); font-weight: var(--semibold); background: var(--inset); color: var(--secondary); margin-right: var(--space-2); font-family: var(--mono); }
.tool-cid { font-family: var(--mono); font-size: var(--size-caption); color: var(--muted); }
.fold-scroll { max-height: 400px; overflow: auto; border: 1px solid var(--separator); border-radius: var(--radius-control); padding: var(--space-1) var(--space-2) var(--space-2); }
.seam-ev { border: 1px solid var(--separator); border-radius: var(--radius); background: var(--surface); overflow: hidden; }
.seam-ev summary { list-style: none; cursor: pointer; padding: var(--space-3) var(--space-4); font-size: var(--size-body); font-weight: var(--bold); display: flex; align-items: baseline; gap: var(--space-2); }
.seam-ev summary::-webkit-details-marker { display: none; }
.seam-ev[open] summary { border-bottom: 1px solid var(--separator); }
table:is(.event-table, .fold-table) { min-width: 38rem; table-layout: fixed; }
table:is(.event-table, .fold-table) th, table:is(.event-table, .fold-table) td { padding: var(--space-2) var(--space-3); white-space: nowrap; text-align: center; }
table:is(.event-table, .fold-table) th:first-child, table:is(.event-table, .fold-table) td:first-child { width: 8%; text-align: left; }
table:is(.event-table, .fold-table) th:nth-child(2) { width: 20%; }
table.event-table th:nth-child(3), table.event-table th:nth-child(4) { width: 14%; }
table:is(.event-table, .fold-table) th:last-child, table:is(.event-table, .fold-table) td:last-child { text-align: right; }
table.event-table td:last-child { white-space: normal; overflow-wrap: anywhere; }
table:is(.event-table, .fold-table) tbody tr { cursor: default; }
table.data.fold-table th, table.data.fold-table td { display: table-cell; }
.qmark { display: inline-flex; align-items: center; justify-content: center; width: var(--hit-size); height: var(--hit-size); padding: 0; border: 1px solid var(--stroke); border-radius: 50%; background: var(--inset); color: var(--muted); font-size: var(--size-caption); line-height: 1; cursor: pointer; user-select: none; vertical-align: middle; flex: none; }
.qmark:hover { color: var(--action); }
.qtip { position: fixed; z-index: 60; max-width: min(380px, 100vw - 24px); max-height: 60dvh; overflow: auto; background: var(--surface); border: 1px solid var(--separator); border-radius: var(--radius-control); box-shadow: var(--shadow); padding: var(--space-2) var(--space-3); font-size: var(--size-table); line-height: var(--leading-table); color: var(--secondary); }
/* #4608: classic folded-block list — the #3917 rows came back next to
   the tree reading (owner decision: keep the master-folded list, drop
   the flame chart). Rules sit after the shared .block-item typography
   on purpose: .block-node overrides must win the cascade. */
.block-item { border-bottom: 1px solid var(--separator); }
.block-item:last-child { border-bottom: none; }
.block-item summary { list-style: none; cursor: pointer; padding: var(--space-2) var(--space-4); display: flex; gap: var(--space-2); align-items: baseline; }
.block-item summary::-webkit-details-marker { display: none; }
.block-item summary:hover { background: var(--inset); }
.block-item .bid { font-family: var(--mono); font-size: var(--size-caption); color: var(--muted); min-width: 52px; }
.block-item .topic { font-weight: var(--semibold); font-size: var(--size-table); flex: 1; }
.block-item .meta { font-size: var(--size-caption); color: var(--secondary); white-space: nowrap; }
.block-item .body { padding: 0 var(--space-4) var(--space-3) 78px; font-size: var(--size-table); color: var(--secondary); white-space: pre-wrap; }
.block-item .body.md { white-space: normal; }
.tier-1 summary .bid { color: var(--action); }
.block-tree { max-height: 70vh; overflow-y: auto; border-top: 1px solid var(--separator); }
.block-node.flash { outline: 2px solid var(--action); outline-offset: 2px; border-radius: var(--radius-control); }
.block-node .block-node { margin-left: var(--space-4); border-left: 2px solid var(--separator); }
.block-node summary { align-items: center; flex-wrap: wrap; row-gap: var(--space-1); }
.block-node summary .blk-copy { margin-left: auto; flex: none; }
.block-node summary .meta { overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; }
.block-node .topic { flex: 1 1 140px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.block-node .body { padding: 0 var(--space-4) var(--space-2) 70px; }
.block-node .blk-content-bar { display: flex; gap: var(--space-2); align-items: center; flex-wrap: wrap; padding: 0 var(--space-4) var(--space-2) 70px; }
.block-node .blk-content { margin: 0 var(--space-4) var(--space-3) 70px; }
tr.child-row td:first-child { padding-left: var(--space-8); position: relative; }
tr.child-row td:first-child::before { content: "↳"; position: absolute; left: 12px; color: var(--muted); }
.child-toggle { margin-left: var(--space-2); padding: 1px var(--space-2); font-size: var(--size-caption); border-radius: var(--pill); border: 1px solid var(--separator); background: var(--inset); color: var(--secondary); cursor: pointer; vertical-align: middle; }
.child-toggle:hover { border-color: var(--action); color: var(--action); }
/* Wave 4.8: Antigravity native compaction headroom bar + project directory grouping */
.headroom-banner { margin-top: var(--space-3); padding: var(--space-3); border-radius: var(--radius); border: 1px solid var(--separator); background: var(--surface); }
.headroom-banner.hr-ok { border-left: 3px solid var(--green); }
.headroom-banner.hr-warn { border-left: 3px solid var(--amber); background: var(--amber-soft); border-color: var(--amber); }
.headroom-banner.hr-critical { border-left: 3px solid var(--red); background: var(--red-soft); border-color: var(--red); }
.hr-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-3); flex-wrap: wrap; }
.hr-title-group { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.hr-title { font-weight: var(--semibold); font-size: var(--size-body); color: var(--ink); }
.hr-summary { font-family: var(--mono); font-size: var(--size-caption); color: var(--ink); }
.hr-track { position: relative; height: 9px; margin-top: var(--space-2); border-radius: var(--pill); background: var(--inset); border: 1px solid var(--separator); overflow: hidden; }
.hr-fill { height: 100%; border-radius: var(--pill); }
.hr-fill.hr-ok { background: var(--green); }
.hr-fill.hr-warn { background: var(--amber); }
.hr-fill.hr-critical { background: var(--red); }
.hr-tick { position: absolute; top: 0; bottom: 0; width: 1.5px; pointer-events: none; opacity: 0.55; }
.hr-tick-200k { width: 2px; background: var(--action); opacity: 0.85; pointer-events: auto; cursor: help; }
.hr-tick-warn { left: 75%; background: var(--amber); }
.hr-tick-crit { left: 90%; background: var(--red); }
.hr-tier-badge { background: var(--amber-soft); color: var(--amber); border-color: var(--amber); font-family: var(--mono); }
.hr-hint { margin-top: var(--space-2); font-size: var(--size-caption); color: var(--secondary); }
.headroom-banner.hr-critical .hr-hint { color: var(--red); font-weight: var(--medium); }
.hr-tier-note { margin-top: var(--space-1); padding-top: var(--space-1); border-top: 1px dashed var(--separator); font-size: var(--size-caption); color: var(--secondary); font-family: var(--mono); }
.hr-tier-note.is-crossed { color: var(--amber); }
.hr-list-wrap { display: flex; flex-direction: column; align-items: flex-end; gap: var(--space-1); margin-top: var(--space-1); max-width: 100%; overflow: hidden; }
.hr-mini-track { position: relative; display: block; width: 100%; max-width: 56px; height: 4px; border-radius: var(--pill); background: var(--inset); border: 1px solid var(--separator); overflow: hidden; flex: none; }
.hr-mini-tick-200k { position: absolute; top: 0; bottom: 0; width: 1.5px; background: var(--action); opacity: 0.85; pointer-events: none; }
.hr-mini-fill { display: block; height: 100%; border-radius: var(--pill); }
.hr-mini-fill.hr-ok { background: var(--green); }
.hr-mini-fill.hr-warn { background: var(--amber); }
.hr-mini-fill.hr-critical { background: var(--red); }
.hr-list-pill { font-family: var(--mono); font-size: var(--size-caption); line-height: 1.25; white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.hr-list-pill.hr-ok { color: var(--muted); }
.hr-list-pill.hr-warn { color: var(--amber); font-weight: var(--semibold); }
.hr-list-pill.hr-critical { color: var(--red); font-weight: var(--bold); }
.badge.proj-tag { max-width: 140px; overflow: hidden; text-overflow: ellipsis; vertical-align: middle; font-family: var(--mono); font-size: var(--size-caption); background: var(--inset); color: var(--secondary); border-color: var(--separator); }
.tree-mode.active, .group-toggle.active { background: var(--surface); color: var(--action); border-color: var(--action); }
tr.proj-group-row { background: var(--surface); cursor: pointer; }
tr.proj-group-row:hover { background: var(--inset); }
td.proj-group-cell { padding: var(--space-2) var(--space-3); border-top: 1px solid var(--separator); border-bottom: 1px solid var(--separator); }
.proj-group-head { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.proj-group-toggle { display: inline-flex; align-items: center; gap: var(--space-2); border: none; background: transparent; color: var(--ink); font: inherit; font-weight: var(--semibold); padding: 0; cursor: pointer; }
.proj-chevron { display: inline-block; width: 12px; color: var(--secondary); font-size: var(--size-caption); }
.proj-group-name { font-family: var(--mono); font-size: var(--size-table); }
.proj-group-count { font-weight: var(--medium); }
@media (max-width: 640px) {
    .hr-head { flex-direction: column; align-items: flex-start; }
    .hr-title-group .hr-title { flex-basis: 100%; }
    .hr-list-wrap { align-items: flex-start; }
}

/* Detail tables and narrow handoff views */
.fold-scroll.event-scroll { max-height: 320px; border: none; border-radius: 0; }
.handoff .tool-chip.t-shell { color: var(--ink); }
.handoff .tool-chip.t-file { color: var(--action); }
.handoff .tool-chip.t-seek { color: var(--green); }
.handoff .tool-chip.t-fold { color: var(--purple); }
.handoff .hblock-head, .handoff .hc-io-head, .hc-head { min-width: 0; flex-wrap: wrap; }
.handoff .hc-io-head { row-gap: var(--space-2); }
.handoff .hc-io-label, .tool-cid { overflow-wrap: anywhere; }
@media (max-width: 720px) {
    .det-tabs { gap: 0; }
    .det-tab { flex: 1 0 auto; padding-inline: var(--space-2); }
    .tree-modes .hint { flex-basis: 100%; }
    .tree-modes .btn, .tree-actions .btn { flex: auto; }
    .fd-grid { grid-template-columns: minmax(0, 1fr); }
    .block-item summary { flex-wrap: wrap; padding-inline: var(--space-2); }
    .block-item .meta { white-space: normal; }
    .block-item .topic { flex: 1 1 140px; white-space: normal; }
    .block-item .body, .block-node .blk-content-bar { padding-inline: var(--space-2); }
    .block-node .blk-content, .block-item .blk-msgs { margin-inline: var(--space-2); }
    .block-node .block-node { margin-left: var(--space-2); }
    .bd-panel .bd-head, .seam-ev summary { flex-wrap: wrap; }
    .g-tip { max-width: min(100%, 300px); }
}
`;
