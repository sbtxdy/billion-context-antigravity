import { WEB_THEME } from "./style-tokens.js";
import { DETAIL_STYLES } from "./style-detail.js";

export const WEB_STYLES = WEB_THEME + String.raw`
* { box-sizing: border-box; }
html { scrollbar-gutter: stable; }
[hidden] { display: none !important; }
html, body, h1, p, dl, dd, pre { margin: 0; }
body {
    background: var(--canvas);
    color: var(--ink);
    font: var(--regular) var(--size-body)/var(--leading-body) var(--sans);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
    accent-color: var(--action);
    -webkit-font-smoothing: antialiased;
}
button, input, select, textarea { color: inherit; font: inherit; font-variant-numeric: tabular-nums; }
input:is([type=checkbox], [type=radio]) { flex: none; width: var(--space-4); height: var(--space-4); margin: 0; }
:is(button, input, select, textarea):disabled { cursor: not-allowed; opacity: 1; }
a { color: var(--action); text-underline-offset: 3px; }
::placeholder { color: var(--muted); opacity: 1; }
:where(button, .btn, select, .search, .field-input, summary, .slink, .nav a, .fork-link, .kv a, #quick-fields a, label:has(> input:is([type=checkbox],[type=radio]))) {
    min-width: var(--hit-size); min-height: var(--hit-size);
}
:is(input, textarea, select, button, a, summary, [tabindex]):focus-visible {
    outline: 2px solid var(--action); outline-offset: 2px;
}
:is(.nav a, summary, .det-tab, .slink, .twrap):focus-visible { outline-offset: -2px; }
.mono, code, pre, .tier-name, .codebox, .logbox { font-family: var(--mono); }
.mono, .sub, .hint, .description, .tier-name, .codebox, .logbox { font-size: var(--size-table); line-height: var(--leading-table); }
.dim, .hint, .sub, .description { color: var(--secondary); }
.faint { color: var(--muted); }
.small, .stat .s { font-size: var(--size-caption); line-height: var(--leading-caption); }
.positive, .good-num { color: var(--green); }
.negative, .form-error { color: var(--red); }
.accent, .more-link { color: var(--action); }
.caption { margin-top: var(--space-1); }
.detail-note, .price-note { margin-top: var(--space-2); }
.text-lines { line-height: var(--leading-body); }
.toolbar, .title-row, .pt-row, .ses-meta, .modes, .chips, .check, .ag-sw-list, .ag-storage-actions {
    display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2);
}
main, .bar-content, body > .banner {
    width: min(100% - 2 * var(--gutter), var(--max-width)); margin-inline: auto;
}
.topbar { position: sticky; top: 0; z-index: 40; background: var(--surface); border-bottom: 1px solid var(--separator); }
@supports (backdrop-filter: blur(1px)) {
    .topbar { background: var(--color-toolbar, var(--material)); backdrop-filter: var(--blur); }
}
.bar-content {
    display: grid; grid-template-columns: 1fr auto 1fr; gap: var(--space-4);
    align-items: center; min-height: var(--bar-height);
}
.brand, .nav, .nav a, .topbar .actions, .fork-link { display: flex; align-items: center; white-space: nowrap; }
.brand { gap: var(--space-2); font-weight: var(--bold); font-size: var(--size-heading); }
.topbar svg { fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.brand .logo { color: var(--action); width: 30px; height: 24px; stroke-width: 3; }
.brand .ver { color: var(--muted); font-family: var(--mono); font-weight: var(--regular); font-size: var(--size-caption); line-height: var(--leading-caption); }
.nav { gap: var(--space-1); }
.nav a {
    justify-content: center; padding: var(--space-2) var(--space-4); text-decoration: none;
    color: var(--secondary); font-weight: var(--semibold); border-radius: var(--radius-control);
}
.nav a:hover, #theme-toggle:hover { background: var(--inset); color: var(--ink); }
.nav a.active { background: transparent; color: var(--action); }
.topbar .actions { justify-self: end; gap: var(--space-4); }
#theme-toggle { padding: var(--space-2); border: 0; color: var(--secondary); background: transparent; }
#theme-toggle svg { width: 20px; height: 20px; }
#theme-toggle .moon { display: var(--moon); }
#theme-toggle .sun { display: var(--sun); }
.fork-link { color: var(--secondary); text-decoration: none; font-size: var(--size-table); }
.fork-link:hover { color: var(--action); text-decoration: underline; }
@media (max-width: 960px) {
    .bar-content { grid-template-columns: auto 1fr auto; }
    .nav { justify-content: center; }
    .nav a { padding-inline: var(--space-3); }
}
@media (max-width: 760px) {
    .bar-content { grid-template-columns: 1fr auto; gap: 0; padding-block: var(--space-1) var(--space-2); }
    .fork-link { display: none; }
    .nav { grid-row: 2; grid-column: 1 / -1; }
    .nav a { flex: 1; padding-inline: var(--space-1); }
}
@media (max-width: 355px) { .brand .ver { display: none; } }

main { padding-block: var(--space-6) var(--space-8); }
.page-head, .card-h {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3);
}
.page-head { margin-bottom: var(--space-4); }
.page-head > *, .toolbar > :not(button, select, input, .btn), .card-h > * { min-width: 0; max-width: 100%; }
h1, .stat .v, .rt-value {
    font-size: var(--size-title); line-height: var(--leading-title); font-weight: var(--bold); letter-spacing: -.02em;
}
.page-head .sub { margin-top: var(--space-1); }
.title-row { align-items: baseline; gap: var(--space-3); }
.title-row .sub { margin: 0; }
.card, .summary-panel, .session-sheet {
    background: var(--surface); border: 1px solid var(--separator); border-radius: var(--radius);
    margin-bottom: var(--space-4); min-width: 0;
}
.card-h {
    padding: var(--space-4) var(--space-4) var(--space-3);
    font-weight: var(--semibold); font-size: var(--size-heading); line-height: var(--leading-heading);
}
.card-h .hint { font-weight: var(--regular); }
.card-b { padding: var(--space-4); }
.card-h + .card-b { padding-top: 0; }
.card-b.flush { padding: 0; }
.card-b.flush:last-child > .twrap, .session-sheet:has(.ses-pager[hidden]) .twrap { border-radius: 0 0 var(--radius) var(--radius); }
.grid { display: grid; gap: var(--space-4); }
.grid.cols-2 { grid-template-columns: repeat(auto-fit, minmax(min(100%, 360px), 1fr)); }
#overview-wait, .empty { padding: var(--space-8) var(--space-4); color: var(--secondary); text-align: center; }
.empty > strong, .empty .big { color: var(--ink); font-size: var(--size-heading); line-height: var(--leading-heading); }
.empty .btn { margin-top: var(--space-3); }
.empty [role=alert] { color: var(--red); }

.banner { display: none; border-radius: var(--radius-group); color: var(--ink); padding: var(--space-3) var(--space-4); font-size: var(--size-table); line-height: var(--leading-table); }
.banner.show { display: block; }
.banner.warn { background: var(--amber-soft); color: var(--amber); }
.banner.err { background: var(--red-soft); color: var(--red); }
.banner.info { background: var(--accent-soft); color: var(--action); }
.banner.ok { background: var(--green-soft); color: var(--green); }
body > .banner { margin-top: var(--space-3); }
.banner .banner-title { font-weight: var(--semibold); margin-bottom: var(--space-1); }
.alert-row { display: flex; align-items: center; gap: var(--space-3); padding-block: var(--space-1); }
.alert-row > span { flex: 1; min-width: 0; }
#bili-data-error, #cfg-parse-error, #ag-health-feedback, .det-pane > .banner { margin-bottom: var(--space-3); }
#bili-data-error:not([hidden]), #ag-health-feedback:not([hidden]) { display: flex; gap: var(--space-3); align-items: center; flex-wrap: wrap; }
#retry-config, #retry-pricing { margin-bottom: var(--space-3); }

.btn {
    display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2);
    background: var(--surface); color: var(--ink); text-decoration: none;
    border: 1px solid var(--stroke); border-radius: var(--radius-control); padding: var(--space-2) var(--space-4);
    cursor: pointer; font-family: var(--sans); font-weight: var(--medium); font-size: var(--size-table); line-height: var(--leading-table);
}
.btn.sm { padding: var(--space-1) var(--space-3); }
.btn:hover { background: var(--accent-soft); border-color: var(--action); color: var(--action); }
.btn.primary { color: var(--action-ink); background: var(--action); border-color: var(--action); }
.btn.primary:hover { text-decoration: underline; }
.btn.busy { pointer-events: none; color: var(--action); background: var(--accent-soft); border: 1px dashed var(--action); }
.btn.copied { border-color: var(--green); color: var(--green); background: var(--green-soft); }
.btn:disabled:not(.busy), .field-input:disabled, .editor:disabled {
    color: var(--secondary); background: var(--inset); border-color: var(--separator); cursor: not-allowed; text-decoration: none;
}
.check, .modes label, #quick-fields label:has(> input[type=checkbox]) {
    display: inline-flex; flex-wrap: nowrap; align-items: center; cursor: pointer; gap: var(--space-2);
}
#quick-fields a, .kv a { display: inline-flex; align-items: center; }
.check, .modes label { font-size: var(--size-table); user-select: none; }
.search, select, .field-input, .editor {
    color: var(--ink); background: var(--surface); border: 1px solid var(--stroke); border-radius: var(--radius-control);
    font-size: var(--size-table); line-height: var(--leading-table);
    min-height: max(36px, var(--hit-size)); max-width: 100%; padding: var(--space-1) var(--space-2);
}
.search:focus, select:focus, .field-input:focus, .editor:focus { border-color: var(--action); }
.field-input, .editor { width: 100%; }
:is(.field-input, .search, select) { min-width: min(100%, var(--hit-size)); }
.badge, .hr-badge, .ag-sw-chip, .chip {
    display: inline-flex; align-items: center; gap: var(--space-1); padding: 1px var(--space-2); border-radius: var(--pill);
    font-weight: var(--medium); font-size: var(--size-caption); line-height: var(--leading-caption);
    background: var(--inset); color: var(--secondary); white-space: nowrap;
}
.badge.proto, .badge.ext { font-family: var(--mono); }
.badge.live, .badge.ok, .hr-badge.hr-ok, .ag-sw-chip.on { background: var(--green-soft); color: var(--green); }
.badge.warn, .hr-badge.hr-warn { background: var(--amber-soft); color: var(--amber); }
.hr-badge.hr-critical { background: var(--red-soft); color: var(--red); }
.ag-storage-note { background: var(--inset); border-radius: var(--radius-control); padding: var(--space-3); margin-top: var(--space-2); }
.ag-storage-note.warn { background: var(--amber-soft); color: var(--amber); }
.ag-storage-actions { margin-top: var(--space-2); }
.ag-cmd { user-select: all; padding: var(--space-1); background: var(--surface); font-size: var(--size-caption); }
.kv { display: grid; grid-template-columns: 160px minmax(0, 1fr); gap: var(--space-2) var(--space-4); font-size: var(--size-table); line-height: var(--leading-table); align-items: baseline; }
.kv .k { color: var(--secondary); }
.kv .v, .setting > *, .price-row > * { min-width: 0; }
.kv .v > .btn { vertical-align: middle; }
.kv .v.toolbar { align-items: center; }
@media (max-width: 720px) {
    .kv { grid-template-columns: minmax(0, 1fr); gap: var(--space-1); }
    .kv .k:not(:first-child) { margin-top: var(--space-2); }
    .health-actions { display: grid; grid-template-columns: repeat(2, 1fr); width: 100%; }
    .health-actions .btn { padding-inline: var(--space-1); }
}

/* Summary, detail metrics and retrieval use one surface per group. */
.summary-grid, .grid.cols-4, .rt-grid { display: grid; gap: 0; grid-template-columns: repeat(5, minmax(0, 1fr)); }
.summary-grid { padding: var(--space-4) 0; row-gap: var(--space-4); }
.summary-foot, .rt-details { border-top: 1px solid var(--separator); padding: var(--space-2) var(--space-4); }
.summary-foot { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: var(--space-1) var(--space-3); }
.calculation[open] { flex: 1 1 100%; }
.calculation > summary, .rt-details summary {
    width: fit-content; cursor: pointer; color: var(--action); font-size: var(--size-table);
    line-height: max(var(--hit-size), var(--leading-body)); font-weight: var(--medium);
}
.calculation-list > div {
    display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: var(--space-3);
    padding-block: var(--space-2); font-size: var(--size-table); line-height: var(--leading-table);
}
.calculation-list > div:has(dd:empty) { display: none; }
.calculation-list dt { color: var(--secondary); }
.stat, .rt-col { min-width: 0; padding-inline: var(--space-4); }
.summary-grid .stat:not(:nth-child(5n+1)), .rt-col + .rt-col { border-left: 1px solid var(--separator); }
.stat .k, .rt-label { color: var(--secondary); font-size: var(--size-table); line-height: var(--leading-table); }
.stat .v, .rt-value { margin-top: var(--space-1); }
.stat .v small, .stat .v .small { font-weight: var(--regular); font-size: var(--size-caption); line-height: var(--leading-caption); letter-spacing: normal; color: var(--secondary); }
.stat .s { color: var(--muted); margin-top: var(--space-1); }
.stat.good .v { color: var(--green); }
.stat.bad .v { color: var(--red); }
.summary-grid .stat:nth-child(n+6) .v { font-size: var(--size-heading); line-height: var(--leading-heading); letter-spacing: normal; }
.grid.cols-4, .rt-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.grid.cols-4 { margin-inline: calc(-1 * var(--space-4)); }
.grid.cols-4 > .stat { padding-block: var(--space-3); border-top: 1px solid var(--separator); }
.grid.cols-4 > .stat .k { display: flex; align-items: center; gap: var(--space-1); min-height: var(--hit-size); }
.grid.cols-4 > .stat .v { overflow-wrap: anywhere; }
.grid.cols-4 > .price-note { grid-column: 1 / -1; padding-inline: var(--space-4); }
.rt-grid { padding-block: var(--space-1) var(--space-4); gap: var(--space-4) 0; }
.rt-label { display: flex; justify-content: space-between; align-items: center; gap: var(--space-1); }
.rt-col dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: var(--space-1) var(--space-2); margin-top: var(--space-3); font-size: var(--size-caption); line-height: var(--leading-caption); }
.rt-col dt, .rt-details { color: var(--secondary); }
.rt-col dd { text-align: right; }
.rt-details p { font-size: var(--size-table); margin-block: var(--space-2); }
#rt-breakdown { color: var(--ink); }
@media (max-width: 980px) {
    .rt-grid, .grid.cols-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .rt-grid .rt-col:nth-child(odd) { border-left: none; }
}
@media (max-width: 720px) {
    .summary-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .summary-grid .stat:nth-child(odd) { border-left: none; }
    .summary-grid .stat:nth-child(even) { border-left: 1px solid var(--separator); }
    .summary-grid .stat .v { font-size: var(--size-heading); line-height: var(--leading-heading); letter-spacing: normal; }
    .summary-foot { padding-block: 0 var(--space-3); }
    .calculation-list > div { grid-template-columns: 1fr; gap: var(--space-1); }
    .rt-details { padding-block: 0; }
}
@media (max-width: 540px) {
    .rt-grid { grid-template-columns: minmax(0,1fr); gap: 0; padding-block: 0; }
    .rt-col { padding-block: var(--space-3); }
    .rt-grid .rt-col + .rt-col { border-left: none; border-top: 1px solid var(--separator); }
    .rt-col dl { margin-top: var(--space-2); }
    .grid.cols-4 > .stat:has(.s:not(:empty)) { grid-column: 1 / -1; }
    .grid.cols-4 .stat .v { font-size: var(--size-heading); line-height: var(--leading-heading); }
}

/* Session controls, shared by the overview and session browser. */
.ses-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); padding: var(--space-4) var(--space-4) 0; }
.ses-toolbar .search { flex: 1 1 220px; }
.ses-filter { max-width: 190px; }
@media (min-width: 1101px) {
    /* Reserve space before the first facet options arrive. */
    #ses-protocol { width: 116px; }
    #ses-client { width: 148px; }
}
.ses-toolbar .btn, .log-info .btn { min-height: max(36px, var(--hit-size)); }
.ses-meta { padding: var(--space-3) var(--space-4); }
#ses-retry { margin-left: auto; }
.ses-pager { justify-content: center; display: flex; align-items: center; gap: var(--space-3); padding: var(--space-3); }
#ses-page-label { min-width: 92px; text-align: center; }
@media (max-width: 1100px) {
    .ses-toolbar { display: grid; grid-template-columns: minmax(0,1fr) repeat(3,auto); }
    .ses-toolbar .search { grid-column: 1 / -1; width: 100%; }
    .ses-filter { max-width: 100%; }
}
@media (min-width: 721px) and (max-width: 1100px) {
    .ses-toolbar { grid-template-columns: repeat(4,minmax(0,1fr)); }
    .ses-toolbar .search { grid-column: 1 / 2; }
    .ses-toolbar #ses-kind { grid-column: 1; }
}
@media (max-width: 720px) {
    .ses-toolbar { grid-template-columns: repeat(6, minmax(0, 1fr)); }
    .ses-filter { grid-column: span 3; width: 100%; }
    .ses-toolbar .btn { grid-column: span 2; padding-inline: var(--space-1); }
    .ses-pager { gap: var(--space-1); }
    .ses-pager .btn { padding-inline: var(--space-2); }
}
table.data, table.mini { width: 100%; border-collapse: collapse; font-size: var(--size-table); line-height: var(--leading-table); }
table.data th, table.mini th {
    text-align: left; font-size: var(--size-caption); font-weight: var(--semibold);
    color: var(--secondary); background: var(--inset); white-space: nowrap;
}
table.data :is(th, td), table.mini :is(th, td) { padding: var(--space-2) var(--space-4); vertical-align: middle; border-bottom: 1px solid var(--separator); }
table.data tr:last-child td, table.mini tr:last-child td { border-bottom: none; }
table.data tr[title], table.data tr.proj-group-row { cursor: pointer; }
table.data tr[title]:hover, table.data tr.proj-group-row:hover { background: var(--inset); }
table.data :is(th, td).num { text-align: right; font-variant-numeric: tabular-nums; }
.slink { display: block; color: inherit; text-decoration: none; }
.slink:hover .row-title { color: var(--action); text-decoration: underline; }
.row-title { display: inline-block; max-width: 100%; color: var(--ink); font-weight: var(--semibold); vertical-align: bottom; }
.row-id { display: block; color: var(--muted); font-family: var(--mono); font-size: var(--size-caption); line-height: var(--leading-caption); margin-top: var(--space-1); }
.clip, .row-id, .row-title, .twide .badge { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.hitc { font-size: var(--size-caption); }
.w-up, .w-title, .twide .badge { display: inline-block; vertical-align: middle; max-width: 100%; }
.w-client { display: inline-block; vertical-align: bottom; max-width: 100%; }
.client-cell .badge { padding-inline: var(--space-1); }
.twrap { overflow-x: auto; }
.tproc table.data { min-width: 800px; }
.twide table.data { min-width: 1160px; table-layout: fixed; }
.twide table.data :is(td,th) { padding-inline: var(--space-1); }
.twide table.data :is(td,th):first-child { padding-inline: var(--space-4) var(--space-2); }
.twide table.data :is(td,th):last-child { padding-inline-end: var(--space-2); }
.twide table.data th { position: relative; height: max(36px,var(--hit-size)); }
.twide .columns-resized :is(th,td) { overflow: hidden; text-overflow: ellipsis; }
.col-resize {
    position: absolute; top: 0; right: 0; width: var(--hit-size); height: 100%;
    padding: 0; border: 0; border-right: 1px solid var(--separator); background: transparent; cursor: col-resize; touch-action: pan-y;
}
.col-resize:hover, .col-resize:focus-visible { background: var(--accent-soft); border-color: var(--action); outline: 2px solid var(--action); outline-offset: -2px; }
.twide table:has(tbody > tr:only-child > td[colspan="13"]:not(.proj-group-cell)) {
    min-width: 0 !important; width: 100% !important; table-layout: auto;
}
.twide table:has(tbody > tr:only-child > td[colspan="13"]:not(.proj-group-cell)) :is(colgroup, thead) { display: none; }
@media (max-width: 720px) {
    .twide table.data { min-width: 520px; }
    .twide :is(th, td):nth-child(n+6), .tproc :is(th, td):nth-child(n+6) { display: none; }
    .twide col:nth-child(n+6) { width: 0 !important; }
    .tproc table.data { min-width: 480px; }
}

/* Quick settings and prices are rows, with independent draft feedback. */
.description { margin-bottom: var(--space-3); }
#quick-fields > .banner { margin-block: var(--space-2); }
#quick-fields > .banner.info { background: none; padding: 0; color: var(--secondary); }
.sync-models { margin-bottom: var(--space-3); }
.form-error:empty, .threshold-note:empty, .form-actions:has(> :only-child[hidden]) { display: none; }
#quick-fields > .setting, .setting-group, .price-row {
    border-top: 1px solid var(--separator); padding-block: var(--space-3);
}
#quick-fields .setting, .setting-group, .price-row {
    display: grid; grid-template-columns: minmax(200px, 32%) minmax(0, 1fr);
    column-gap: var(--space-6); row-gap: var(--space-1); align-items: center;
}
.setting-group > .setting { grid-column: 1 / -1; }
.setting > label, .setting > label + .field-input { justify-self: start; }
.setting > label { font-weight: var(--medium); }
.setting > label > input[type=checkbox] { flex: none; }
.setting-note, .threshold-note { grid-column: 2; font-size: var(--size-caption); line-height: var(--leading-caption); color: var(--secondary); }
.gc-options { font-size: var(--size-table); }
.gc-options .small { flex-basis: 100%; }
#quick-session-gc-days { width: 88px; }
#quick-pack { max-width: 320px; }
#quick-prm, #quick-sumfloor, #quick-nudge { width: 140px; }
.tiers, .stepper { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
.tiers { column-gap: var(--space-4); }
.stepper { flex-wrap: nowrap; }
.stepper .btn { min-width: max(var(--hit-size), 36px); min-height: max(var(--hit-size), 36px); padding: var(--space-1); }
.tier-name { color: var(--secondary); }
.tiers input { width: 96px; }
.more-link { margin-top: var(--space-2); font-size: var(--size-table); }
.cfg-dirty-note { color: var(--amber); margin-top: var(--space-3); font-weight: var(--semibold); }
#page-config .card:has(.cfg-dirty-note:not([hidden])) { border-color: var(--amber) !important; }
.form-actions, .price-add, .connection-status, #cfg-relay-warn { margin-top: var(--space-4); }
#pricing-status { font-weight: var(--regular); }
.price-head, .price-head .mono { min-width: 0; }
.price-head [data-del] { margin-left: auto; padding-inline: var(--space-2); color: var(--secondary); }
.price-head [data-del]:hover { background: var(--red-soft); border-color: var(--red); color: var(--red); }
.price-fields { display: grid; gap: var(--space-2); grid-template-columns: repeat(4, minmax(0,1fr)); }
.price-fields label { display: grid; gap: var(--space-1); min-width: 0; }
.price-fields input { text-align: right; }
#pricing-add-model { flex: 1 1 240px; max-width: 480px; }
#cfg-path, #log-path { min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.modes { column-gap: var(--space-4); margin-bottom: var(--space-2); }
.editor { min-height: 240px; resize: vertical; white-space: pre; overflow: auto; tab-size: 2; }
#cfg-file-edit { margin-top: var(--space-3); }
@media (max-width: 880px) {
    #quick-fields .setting, .setting-group, .price-row { grid-template-columns: minmax(0,1fr); gap: var(--space-2); }
    .setting-note, .threshold-note { grid-column: 1; }
    .setting:has(> label input[type=checkbox]) > div:not(:empty) { padding-left: var(--space-6); }
    .setting > div:empty { display: none; }
}
@media (max-width: 540px) {
    .price-fields { grid-template-columns: repeat(2,minmax(0,1fr)); }
    .stepper input, #quick-nudge { flex: 1 1 88px; }
    .tiers .stepper { width: 100%; }
    #page-config .form-actions .btn { flex: 1; }
    #page-config .form-actions .small { flex-basis: 100%; }
}

#page-connect { max-width: 840px; margin-inline: auto; }
.connections .card-h:not(:first-child) { border-top: 1px solid var(--separator); }
.copy-row { display: flex; align-items: flex-start; gap: var(--space-2); }
.copy-row .btn { min-height: max(var(--hit-size), 44px); flex-shrink: 0; }
.codebox {
    background: var(--inset); color: var(--ink); border-radius: var(--radius-control);
    padding: var(--space-3);
}
.copy-row .codebox { flex: 1; min-width: 0; white-space: pre-wrap; word-break: break-all; user-select: all; }

.log-controls, .log-search, .log-options, .log-info { display: flex; flex-wrap: wrap; align-items: center; }
.log-controls { gap: var(--space-3) var(--space-6); }
.log-search { flex: 1 1 440px; }
.log-search input { flex: 1 1 140px; min-width: 0; }
.log-options { column-gap: var(--space-4); }
.log-info { justify-content: space-between; margin-top: var(--space-3); }
.log-path { grid-template-columns: auto minmax(0, 1fr); margin-top: var(--space-2); align-items: center; }
.log-path .v { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; min-height: max(var(--hit-size), 36px); }
#log-count { min-height: var(--leading-caption); }
#log-path { min-width: 0; }
.logbox {
    border-top: 1px solid var(--separator); padding: var(--space-4); max-height: 72vh;
    overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere;
}
.lm-ctx { color: var(--secondary); }
.lm-hit { color: var(--ink); background: var(--accent-soft); border-radius: var(--radius-xs); }
@media (max-width: 600px) {
    .log-search { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); }
    .log-search input { grid-column: 1 / -1; width: 100%; }
    .log-options, .log-info .toolbar { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); width: 100%; gap: var(--space-1) var(--space-2); }
    .log-info .btn { padding-inline: var(--space-1); }
    .log-path { grid-template-columns: minmax(0,1fr); }
    .log-path .v { min-height: calc(3 * var(--leading-caption)); }
}

/* Floating feedback and manual copy */
.toast-host {
    position: fixed; bottom: max(var(--space-4), env(safe-area-inset-bottom)); right: var(--space-4);
    max-width: calc(100vw - var(--space-8)); overflow-wrap: anywhere;
    display: flex; flex-direction: column-reverse; gap: var(--space-2); z-index: 100; pointer-events: none;
}
.toast {
    background: var(--surface); border: 1px solid var(--separator); border-left: 3px solid var(--action);
    border-radius: var(--radius-control); padding: var(--space-2) var(--space-3); font-size: var(--size-table); box-shadow: var(--shadow);
    max-width: 380px;
}
.toast.ok { border-left-color: var(--green); }
.toast.err { border-left-color: var(--red); }

.spin { display: inline-block; width: 13px; height: 13px; border: 2px solid var(--separator); border-top-color: var(--action); border-radius: 50%; animation: spin var(--motion-spin) linear infinite; vertical-align: -2px; }
@keyframes spin { to { transform: rotate(360deg); } }

#copy-manual {
    position: fixed; z-index: 110; inset-inline: 12px; bottom: max(12px, env(safe-area-inset-bottom));
    margin: 0 auto; max-width: 38rem; max-height: min(60dvh, calc(100dvh - 144px)); overflow: auto;
    display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-2); align-items: center; padding: var(--space-3); background: var(--surface); box-shadow: var(--shadow);
}
#copy-manual textarea { grid-column: 1 / -1; grid-row: 2; }
#copy-manual button { grid-column: 2; grid-row: 1; }
#copy-manual textarea { resize: vertical; }
#copy-manual button { flex: none; }
.copied-hint {
    position: fixed; z-index: 60; transform: translate(-50%, 0); background: var(--surface);
    border: 1px solid var(--separator); color: var(--green); font-size: var(--size-caption); line-height: 1;
    padding: var(--space-1) var(--space-3); border-radius: var(--radius-group); box-shadow: var(--shadow);
    pointer-events: none; white-space: nowrap;
}
@media (max-width: 720px) {
    .toast-host { left: var(--space-4); right: var(--space-4); max-width: none; }
    .toast { margin-inline: auto; }
}

${DETAIL_STYLES}

/* Press feedback lives on a stable target. Only the icon can move. */
[data-pressed] { box-shadow: inset 0 0 0 1px currentColor; }
:is(.nav a, .det-tab, .tree-mode, .group-toggle) { position: relative; isolation: isolate; }
:is(.nav a, .det-tab, .tree-mode, .group-toggle)::before {
    content: ""; position: absolute; inset: 0; z-index: -1; pointer-events: none;
    border-radius: inherit; background: var(--accent-soft); opacity: 0;
}
.det-tab::before { inset: auto 0 -2px; height: 2px; background: var(--action); }
:is(.nav a, .det-tab, .tree-mode, .group-toggle).active::before { opacity: 1; }
:is(.nav a, .det-tab, .tree-mode, .group-toggle)[data-pressed] { color: var(--action); }
:is(.slink, summary, label, .proj-group-toggle, tr[title], tr.proj-group-row)[data-pressed] { background: var(--accent-soft); }
.btn:not(.primary)[data-pressed], #theme-toggle[data-pressed] { background: var(--inset); }
.btn.primary[data-pressed] { background: color-mix(in srgb, var(--action) 88%, var(--ink)); }
.blk-content-btn[aria-busy="true"] { border-style: dashed; color: var(--action); }
:is(.g-node, .tchip):active rect { stroke: var(--action); stroke-width: 2.4; }

@media (prefers-reduced-motion: no-preference) {
    :root[data-interactive] :is(.nav a, .det-tab, .tree-mode, .group-toggle)::before {
        transition: opacity var(--motion-select) var(--ease-settle);
    }
    :is(.btn, .fork-link) > svg { transition: transform var(--motion-release) var(--ease-settle); }
    :is(.btn, .fork-link)[data-pressed] > svg { transform: translateY(1px); transition-duration: var(--motion-press); }

    /* Initial styles also cover the first frame after display:none. Exit is
       explicit so expiry never waits on a transitionend event. */
    .toast, .copied-hint, .qtip, #copy-manual {
        transition: opacity var(--motion-enter) var(--ease-settle), transform var(--motion-enter) var(--ease-settle);
    }
    .toast.leaving, .copied-hint.leaving {
        transition-duration: var(--motion-exit); transition-timing-function: var(--ease-leave);
        opacity: 0; transform: translateY(6px);
    }
    .copied-hint.leaving { transform: translate(-50%, 4px); }
    @starting-style {
        .toast, #copy-manual { opacity: 0; transform: translateY(6px); }
        .copied-hint { opacity: 0; transform: translate(-50%, 4px); }
        .qtip { opacity: 0; }
    }
}

/* Framed hosts supply the outside canvas and pin a theme with data-theme. */
.embed .topbar { display: none; }
.embed { --canvas: transparent; --radius: var(--radius-control); --bar-height: 0px; --gutter: var(--space-2); }
.embed main { max-width: none; padding-block: var(--space-2) var(--space-4); }
.embed .tproc table.data { min-width: 0; }
.embed .twide table.data { min-width: 0; }
.embed :is(.twide, .tproc) :is(th,td):nth-child(n+6) { display: none; }
.embed .twide col:nth-child(n+6) { width: 0 !important; }
@media (max-width: 560px) {
    .embed .twide table:not(.columns-resized) col:nth-child(n+2):nth-child(-n+5) { width: 16% !important; }
    .embed .twide table.data :is(td,th) { padding-inline: var(--space-1); }
    .embed .twide table.data th { white-space: normal; }
    .embed .twide .badge { padding-inline: var(--space-1); }
}
@media (prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active) {
    .topbar { backdrop-filter: none; background: var(--surface); }
    body.embed { --canvas: var(--bg); }
    .toast, .copied-hint, .qtip, .g-tip, #copy-manual { box-shadow: none; }
}
@media (prefers-contrast: more) {
    body {
        --text-muted: var(--text); --text-faint: var(--text);
        --secondary: var(--ink); --muted: var(--ink); --separator: var(--ink);
        --stroke: var(--ink); --border-soft: var(--ink);
    }
    .nav a.active, .det-tab.active, .tree-mode.active, .group-toggle.active { text-decoration: underline; }
    .banner, .badge, .hr-badge { outline: 1px solid currentColor; outline-offset: -1px; }
}
@media (forced-colors: active) {
    body { --surface: Canvas; --inset: Canvas; --stroke: ButtonText; --separator: CanvasText; --action: LinkText; }
    .nav a.active, .det-tab.active, .tree-mode.active, .group-toggle.active { outline: 2px solid Highlight; outline-offset: -2px; text-decoration: underline; }
    .hr-fill, .hr-mini-fill, .bar-fill { forced-color-adjust: none; background: Highlight !important; }
    .toast, #copy-manual, .qtip, .copied-hint, .banner { border: 2px solid CanvasText; }
    [data-pressed] { text-decoration: underline; outline: 2px solid Highlight; outline-offset: -3px; }
    .btn, .badge, .hr-badge, #theme-toggle { border: 1px solid ButtonText; }
    .btn:disabled { border-color: GrayText; }
    :focus-visible { outline-color: Highlight; }
}
@media (prefers-reduced-motion: reduce) {
    .spin, .toast, .copied-hint { animation: none; }
    .bar-fill, .hr-fill { transition: none; }
    /* Leaving the no-preference query alone can let an in-flight transition
       run to completion. Explicitly drop its property as well. */
    :is(.nav a, .det-tab, .tree-mode, .group-toggle)::before,
    :is(.btn, .fork-link) > svg, .toast, .copied-hint, .qtip, #copy-manual { transition: none; }
}
`;
