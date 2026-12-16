import { WEB_CLIENT } from "./client.js";
import { WEB_STYLES } from "./styles.js";
import { translate } from "./i18n.js";

const zh = (key: string) => translate("zh-CN", key);

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (char) =>
        char === "&" ? "&amp;" : char === "<" ? "&lt;" : char === ">" ? "&gt;" : char === '"' ? "&quot;" : "&#39;");
}

export function renderPage(origin: string, version: string, embed = false, theme?: "light" | "dark"): string {
    const o = escapeHtml(origin);
    return `<!doctype html><html lang="zh-CN"${theme ? ` data-theme="${theme}"` : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/x-icon" href="/favicon.ico"><title>billion-context</title><style>${WEB_STYLES}</style></head><body${embed ? ' class="embed"' : ""}>
<header class="topbar"><div class="brand"><span class="logo">∞</span>billion-context<span class="ver">v${version}</span></div><nav class="nav"><a href="#/overview" data-nav="overview" class="active" data-i18n="nav.overview">${zh("nav.overview")}</a><a href="#/sessions" data-nav="sessions" data-i18n="nav.sessions">${zh("nav.sessions")}</a><a href="#/config" data-nav="config" data-i18n="nav.config">${zh("nav.config")}</a><a href="#/connect" data-nav="connect" data-i18n="nav.connect">${zh("nav.connect")}</a><a href="#/logs" data-nav="logs" data-i18n="nav.logs">${zh("nav.logs")}</a></nav><div class="actions"><button id="theme-toggle" class="btn sm" type="button" data-i18n-title="theme.toggle_tip" title="${zh("theme.toggle_tip")}">🌓</button><a class="fork-link" href="https://github.com/ranxianglei/billion-context" target="_blank" rel="noopener" data-i18n="fork.label">${zh("fork.label")}</a></div></header>
<div id="passthrough-banner" class="banner warn" hidden></div>
<div id="restart-required-banner" class="banner warn" hidden></div>
<div id="storage-degraded-banner" class="banner warn" hidden></div>
<div id="storage-second-process-banner" class="banner warn" hidden></div>
<div id="split-brain-banner" class="banner err" hidden></div>
<div id="resolver-wedge-banner" class="banner warn" hidden></div>
<div id="conflicts-banner" class="banner warn" hidden></div>
<div id="alerts-banner" class="banner err" hidden></div>
<main>
<section id="page-overview" class="page">
<div class="page-head"><div><h1 data-i18n="ov.title">${zh("ov.title")}</h1><div class="sub" data-i18n="ov.sub">${zh("ov.sub")}</div></div></div>
<div class="grid cols-4">
<div class="stat"><div class="k" data-i18n="ov.total_sessions">${zh("ov.total_sessions")}</div><div class="v" id="st-sessions">—</div><div class="s" id="st-sessions-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.total_requests">${zh("ov.total_requests")}</div><div class="v" id="st-reqs">—</div></div>
<div class="stat good"><div class="k" data-i18n="ov.gross_saved">${zh("ov.gross_saved")}</div><div class="v" id="st-gross">—</div><div class="s" id="st-gross-sub" data-i18n="common.none">${zh("common.none")}</div></div>
<div class="stat good"><div class="k" data-i18n="ov.net_saved">${zh("ov.net_saved")}</div><div class="v" id="st-netsaved">—</div><div class="s" id="st-net-sub"></div></div>
<div class="stat" id="st-payback-card"><div class="k" data-i18n="ov.payback">${zh("ov.payback")}</div><div class="v" id="st-payback">—</div><div class="s" id="st-payback-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.global_hitpct">${zh("ov.global_hitpct")}</div><div class="v" id="st-hitpct">—</div><div class="s" id="st-hit-split" data-i18n="common.none">${zh("common.none")}</div></div>
<div class="stat"><div class="k" data-i18n="ov.input_tokens">${zh("ov.input_tokens")}</div><div class="v" id="st-input">—</div><div class="s" id="st-input-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.cached_tokens">${zh("ov.cached_tokens")}</div><div class="v" id="st-cached">—</div><div class="s" id="st-cached-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.output_tokens">${zh("ov.output_tokens")}</div><div class="v" id="st-output">—</div><div class="s" id="st-output-sub"></div></div>
<div class="stat"><div class="k" data-i18n="ov.spend">${zh("ov.spend")}</div><div class="v" id="st-spend">—</div><div class="s" id="st-spend-sub"></div></div>
</div>
<div class="dim small" style="margin-top:8px" data-i18n="common.price_est_note">${zh("common.price_est_note")}</div>
<div style="margin-top:16px">
<div class="card"><div class="card-h"><span data-i18n="ov.by_protocol">${zh("ov.by_protocol")}</span></div><div class="card-b flush"><div class="twrap tproc"><table class="data"><thead><tr><th data-i18n="common.protocol">${zh("common.protocol")}</th><th class="num" data-i18n="common.sessions">${zh("common.sessions")}</th><th class="num" data-i18n="ses.th_reqs">${zh("ses.th_reqs")}</th><th class="num" data-i18n="ov.input_tokens">${zh("ov.input_tokens")}</th><th class="num" data-i18n="ov.cached_tokens">${zh("ov.cached_tokens")}</th><th class="num" data-i18n="ses.th_hit">${zh("ses.th_hit")}</th><th class="num" data-i18n="ses.th_saved">${zh("ses.th_saved")}</th><th class="num" data-i18n="ses.th_folds">${zh("ses.th_folds")}</th></tr></thead><tbody id="protocol-body"></tbody></table></div></div></div>
<div class="card" style="margin-top:16px"><div class="card-h"><span data-i18n="ov.ag_health">${zh("ov.ag_health")}</span><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><button id="ag-diag-copy-btn" class="btn sm" data-i18n="ov.ag_diag_copy">${zh("ov.ag_diag_copy")}</button><button id="ag-backup-btn" class="btn sm" data-i18n="ov.ag_backup_btn">${zh("ov.ag_backup_btn")}</button><button id="ag-compact-btn" class="btn sm" data-i18n="ov.ag_compact_btn">${zh("ov.ag_compact_btn")}</button><button id="ag-gc-btn" class="btn sm" data-i18n="ov.ag_gc_btn">${zh("ov.ag_gc_btn")}</button></div></div><div class="card-b"><dl class="kv">
<div class="k" data-i18n="ov.ag_storage">${zh("ov.ag_storage")}</div><div class="v"><div class="mono" id="ag-health-storage">—</div><div id="ag-health-storage-note" class="ag-storage-note" hidden></div></div>
<div class="k" data-i18n="ov.ag_switches">${zh("ov.ag_switches")}</div><div class="v ag-sw-list" id="ag-health-switches">—</div>
<div class="k" data-i18n="ov.ag_pricing">${zh("ov.ag_pricing")}</div><div class="v" id="ag-health-pricing">—</div>
<div class="k" data-i18n="ov.ag_diag">${zh("ov.ag_diag")}</div><div class="v" id="ag-health-diag">—</div>
<div class="k" data-i18n="ov.ag_safety">${zh("ov.ag_safety")}</div><div class="v" id="ag-health-safety">—</div>
</dl></div></div>
<div class="card" style="margin-top:16px"><div class="card-h"><span data-i18n="sys.title">${zh("sys.title")}</span></div><div class="card-b"><dl class="kv">
<div class="k" data-i18n="sys.version">${zh("sys.version")}</div><div class="v mono" id="sys-version"></div>
<div class="k" data-i18n="sys.lane">${zh("sys.lane")}</div><div class="v mono" id="sys-lane"></div>
<div class="k" data-i18n="sys.inflight">${zh("sys.inflight")}</div><div class="v mono" id="sys-inflight">0</div>
</dl></div></div>
</div>
<div class="card" style="margin-top:16px"><div class="card-h"><span data-i18n="ov.recent">${zh("ov.recent")}</span><a class="btn sm" href="#/sessions" data-i18n="ov.view_all">${zh("ov.view_all")}</a></div><div class="card-b flush"><div class="twrap twide"><table class="data"><colgroup><col><col style="width:52px"><col style="width:84px"><col style="width:104px"><col style="width:48px"><col style="width:80px"><col style="width:62px"><col style="width:62px"><col style="width:190px"><col style="width:72px"><col style="width:48px"><col style="width:48px"><col style="width:56px"></colgroup><thead><tr>
<th data-i18n="ses.th_title">${zh("ses.th_title")}</th><th data-i18n="ses.th_client">${zh("ses.th_client")}</th><th data-i18n="ses.th_proto">${zh("ses.th_proto")}</th><th data-i18n="ses.th_upstream">${zh("ses.th_upstream")}</th><th class="num" data-i18n="ses.th_reqs">${zh("ses.th_reqs")}</th><th class="num" data-i18n="ses.th_ctx">${zh("ses.th_ctx")}</th><th class="num" data-i18n="ses.th_input">${zh("ses.th_input")}</th><th class="num" data-i18n="ses.th_saved">${zh("ses.th_saved")}</th><th class="num" data-i18n="ses.th_hit">${zh("ses.th_hit")}</th><th class="num" title="${zh("ses.th_switches_tip")}" data-i18n-title="ses.th_switches_tip" data-i18n="ses.th_switches">${zh("ses.th_switches")}</th><th class="num" data-i18n="ses.th_folds">${zh("ses.th_folds")}</th><th class="num" data-i18n="ses.th_blocks">${zh("ses.th_blocks")}</th><th data-i18n="ses.th_seen">${zh("ses.th_seen")}</th>
</tr></thead><tbody id="recent-body"></tbody></table></div></div></div>
</section>
<section id="page-sessions" class="page" hidden>
<div id="sessions-list-view">
<div class="page-head"><div><h1 data-i18n="ses.title">${zh("ses.title")}</h1><div class="sub" data-i18n="ses.sub">${zh("ses.sub")}</div></div>
<div class="ses-toolbar"><input id="ses-search" type="search" class="search" placeholder="${zh("ses.search_ph")}" data-i18n-ph="ses.search_ph"><select id="ses-protocol" class="ses-filter" data-i18n-title="ses.filter_protocol_tip" title="${zh("ses.filter_protocol_tip")}"></select><select id="ses-client" class="ses-filter" data-i18n-title="ses.filter_client_tip" title="${zh("ses.filter_client_tip")}"></select><select id="ses-state" class="ses-filter" data-i18n-title="ses.filter_state_tip" title="${zh("ses.filter_state_tip")}"><option value="" data-i18n="ses.filter_state_all">${zh("ses.filter_state_all")}</option><option value="live" data-i18n="ses.filter_state_live">${zh("ses.filter_state_live")}</option><option value="history" data-i18n="ses.filter_state_history">${zh("ses.filter_state_history")}</option></select><select id="ses-kind" class="ses-filter" data-i18n-title="ses.filter_kind_tip" title="${zh("ses.filter_kind_tip")}"><option value="" data-i18n="ses.filter_kind_all">${zh("ses.filter_kind_all")}</option><option value="top" data-i18n="ses.filter_kind_top">${zh("ses.filter_kind_top")}</option><option value="child" data-i18n="ses.filter_kind_child">${zh("ses.filter_kind_child")}</option></select><button id="ses-group-project" type="button" class="btn sm group-toggle" aria-pressed="false" data-i18n="ses.group_by_project" data-i18n-title="ses.group_by_project_tip" title="${zh("ses.group_by_project_tip")}">${zh("ses.group_by_project")}</button><button id="ses-reset-filters" class="btn sm" data-i18n="ses.reset_filters">${zh("ses.reset_filters")}</button><button id="ses-refresh" class="btn sm"><span data-i18n="ses.refresh">${zh("ses.refresh")}</span></button></div></div>
<div class="ses-meta"><span id="ses-count" class="dim small"></span><span id="ses-empty-hint" class="dim small" hidden></span></div>
<div class="card"><div class="card-b flush"><div class="twrap twide"><table class="data"><colgroup><col><col style="width:52px"><col style="width:84px"><col style="width:104px"><col style="width:48px"><col style="width:80px"><col style="width:62px"><col style="width:62px"><col style="width:190px"><col style="width:72px"><col style="width:48px"><col style="width:48px"><col style="width:56px"></colgroup><thead><tr>
<th data-i18n="ses.th_title">${zh("ses.th_title")}</th><th data-i18n="ses.th_client">${zh("ses.th_client")}</th><th data-i18n="ses.th_proto">${zh("ses.th_proto")}</th><th data-i18n="ses.th_upstream">${zh("ses.th_upstream")}</th><th class="num" data-i18n="ses.th_reqs">${zh("ses.th_reqs")}</th><th class="num" data-i18n="ses.th_ctx">${zh("ses.th_ctx")}</th><th class="num" data-i18n="ses.th_input">${zh("ses.th_input")}</th><th class="num" data-i18n="ses.th_saved">${zh("ses.th_saved")}</th><th class="num" data-i18n="ses.th_hit">${zh("ses.th_hit")}</th><th class="num" title="${zh("ses.th_switches_tip")}" data-i18n-title="ses.th_switches_tip" data-i18n="ses.th_switches">${zh("ses.th_switches")}</th><th class="num" data-i18n="ses.th_folds">${zh("ses.th_folds")}</th><th class="num" data-i18n="ses.th_blocks">${zh("ses.th_blocks")}</th><th data-i18n="ses.th_seen">${zh("ses.th_seen")}</th>
</tr></thead><tbody id="sessions-body"></tbody></table></div></div></div>
<div class="ses-pager"><button id="ses-prev" class="btn sm" data-i18n="ses.prev_page">${zh("ses.prev_page")}</button><span id="ses-page-label" class="dim small"></span><button id="ses-next" class="btn sm" data-i18n="ses.next_page">${zh("ses.next_page")}</button></div>
</div>
<section id="session-detail-view" hidden></section>
</section>
<section id="page-config" class="page" hidden>
<div class="page-head"><div><h1 data-i18n="cfg.title">${zh("cfg.title")}</h1><div class="sub" data-i18n="cfg.sub">${zh("cfg.sub")}</div></div><div><button id="reload-config-disk" class="btn sm" data-i18n="cfg.reload_disk">${zh("cfg.reload_disk")}</button></div></div>
<div id="cfg-parse-error" class="banner err" hidden></div>
<div class="card" id="card-quick"><div class="card-h"><span data-i18n="cfg.quick">${zh("cfg.quick")}</span></div><div class="card-b">
<p class="dim small" style="margin:0 0 12px" data-i18n="cfg.quick_desc">${zh("cfg.quick_desc")}</p>
<div id="quick-fields" style="display:flex;flex-direction:column;gap:12px"></div>
<div class="cfg-dirty-note small" style="margin-top:10px;color:#9a6700" hidden><span data-i18n="cfg.unsaved">${zh("cfg.unsaved")}</span></div>
<div style="margin-top:14px"><button id="save-quick" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button></div>
</div></div>
<div class="card" id="card-pricing"><div class="card-h"><span data-i18n="cfg.pricing">${zh("cfg.pricing")}</span></div><div class="card-b">
<p class="dim small" style="margin:0 0 12px" data-i18n="cfg.pricing_desc">${zh("cfg.pricing_desc")}</p>
<div id="pricing-fields" style="display:flex;flex-direction:column;gap:12px"><span class="dim small" data-i18n="common.loading">${zh("common.loading")}</span></div>
<div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
<input id="pricing-add-model" class="field-input mono" style="flex:1;min-width:220px" placeholder="${zh("cfg.pricing_add_ph")}">
<button id="pricing-add-btn" class="btn sm" data-i18n="cfg.pricing_add">${zh("cfg.pricing_add")}</button>
</div>
<div class="cfg-dirty-note small" style="margin-top:10px;color:#9a6700" hidden><span data-i18n="cfg.unsaved">${zh("cfg.unsaved")}</span></div>
<div style="margin-top:10px"><button id="save-pricing" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button></div>
</div></div>
<div class="card" id="card-file"><div class="card-h"><span data-i18n="cfg.file">${zh("cfg.file")}</span></div><div class="card-b">
<p class="dim small" style="margin:0 0 8px" data-i18n="cfg.file_desc">${zh("cfg.file_desc")}</p>
<dl class="kv"><div class="k" data-i18n="dt.config_file">${zh("dt.config_file")}</div><div class="v" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span id="cfg-path" class="mono dim small"></span><button id="copy-cfg-file" class="btn sm copy-btn" data-copy=""><span data-i18n="common.copy">${zh("common.copy")}</span></button></div></dl>
<textarea id="cfg-file-edit" class="editor mono codebox" spellcheck="false"></textarea>
<div id="cfg-relay-warn" class="banner warn" style="margin-top:10px" hidden></div>
<div class="cfg-dirty-note small" style="margin-top:10px;color:#9a6700" hidden><span data-i18n="cfg.unsaved">${zh("cfg.unsaved")}</span></div>
<div style="margin-top:10px"><button id="save-file" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button></div>
</div></div>
<div class="grid cols-2" style="margin-top:16px">
<div class="card"><div class="card-h"><span data-i18n="cfg.upstream_net">${zh("cfg.upstream_net")}</span></div><div class="card-b">
<div class="modes">
<label><input type="radio" name="proxy-mode" value="auto" checked><span data-i18n="cfg.up_auto">${zh("cfg.up_auto")}</span></label>
<label><input type="radio" name="proxy-mode" value="manual"><span data-i18n="cfg.up_manual">${zh("cfg.up_manual")}</span></label>
<label><input type="radio" name="proxy-mode" value="direct"><span data-i18n="cfg.up_direct">${zh("cfg.up_direct")}</span></label>
</div>
<input id="proxy-url" class="field-input mono" type="text" placeholder="http://127.0.0.1:7897" spellcheck="false">
<dl class="kv" style="margin-top:12px">
<div class="k" data-i18n="cfg.state">${zh("cfg.state")}</div><div class="v" id="up-state">—</div>
</dl>
<div style="margin-top:12px;display:flex;gap:10px;align-items:center;flex-wrap:wrap"><button id="save-upstream" class="btn"><span data-i18n="cfg.save">${zh("cfg.save")}</span></button><button id="test-upstream" class="btn"><span data-i18n="cfg.test_btn">${zh("cfg.test_btn")}</span></button><span class="dim small" data-i18n="cfg.test_hint">${zh("cfg.test_hint")}</span></div>
</div></div>
<div class="card"><div class="card-h"><span data-i18n="cfg.passthrough">${zh("cfg.passthrough")}</span></div><div class="card-b"><p class="dim small" style="margin:0 0 10px" data-i18n="cfg.passthrough_desc">${zh("cfg.passthrough_desc")}</p><div class="pt-row"><span id="pt-state" class="badge disk">—</span><span id="pt-source" class="dim small"></span></div><div style="margin-top:10px"><button id="clear-passthrough" class="btn sm" hidden><span data-i18n="cfg.pt_clear">${zh("cfg.pt_clear")}</span></button></div></div></div>
</div>
</section>
<section id="page-logs" class="page" hidden>
<div class="page-head"><div><h1 data-i18n="logs.title">${zh("logs.title")}</h1><div class="sub" data-i18n="logs.sub">${zh("logs.sub")}</div></div></div>
<div class="card"><div class="card-b">
<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px">
<input id="log-search" type="search" class="search" placeholder="${zh("logs.filter_ph")}" data-i18n-ph="logs.filter_ph">
<select id="log-level" style="border:1px solid var(--border);border-radius:8px;padding:6px 8px;font-size:13px;background:var(--bg-muted)"><option value="" data-i18n="logs.level_all">${zh("logs.level_all")}</option><option value="warn" data-i18n="logs.level_warn">${zh("logs.level_warn")}</option><option value="error" data-i18n="logs.level_error">${zh("logs.level_error")}</option></select>
<select id="log-lines" style="border:1px solid var(--border);border-radius:8px;padding:6px 8px;font-size:13px;background:var(--bg-muted)"><option value="200">200</option><option value="500" selected>500</option><option value="1000">1000</option><option value="2000">2000</option></select>
<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--text-muted);cursor:pointer"><input type="checkbox" id="log-ctx" checked style="accent-color:#4a9eff"><span data-i18n="logs.ctx">${zh("logs.ctx")}</span></label>
<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--text-muted);cursor:pointer"><input type="checkbox" id="log-win" style="accent-color:#4a9eff"><span data-i18n="logs.win">${zh("logs.win")}</span></label>
<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--text-muted);cursor:pointer"><input type="checkbox" id="log-pause" style="accent-color:#4a9eff"><span data-i18n="logs.pause">${zh("logs.pause")}</span></label>
<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--text-muted);cursor:pointer"><input type="checkbox" id="log-follow" checked style="accent-color:#4a9eff"><span data-i18n="logs.follow">${zh("logs.follow")}</span></label>
<span id="log-count" class="dim small"></span>
<button id="log-dl" class="btn sm" data-i18n="logs.dl">${zh("logs.dl")}</button>
<button id="log-dl-all" class="btn sm" data-i18n="logs.dl_all">${zh("logs.dl_all")}</button>
</div>
<dl class="kv"><div class="k" data-i18n="logs.path">${zh("logs.path")}</div><div class="v" style="display:flex;gap:8px;align-items:center"><span id="log-path" class="mono dim small"></span><button id="copy-log-path" class="btn sm copy-btn" data-copy="" data-i18n="common.copy">${zh("common.copy")}</button></div></dl>
</div></div>
<div class="card" style="margin-top:16px"><div class="card-b flush"><pre id="log-body" class="logbox"></pre></div></div>
</section>
<section id="page-connect" class="page" hidden>
<div class="page-head"><div><h1 data-i18n="con.ag_title">${zh("con.ag_title")}</h1><div class="sub" data-i18n="con.ag_sub">${zh("con.ag_sub")}</div></div></div>
<div class="card"><div class="card-h"><span data-i18n="con.origin">${zh("con.origin")}</span></div><div class="card-b"><div class="copy-row"><pre class="codebox">${o}</pre><button class="btn sm copy-btn" data-copy="${o}"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div></div></div>
<div class="card" style="margin-top:16px"><div class="card-h"><span data-i18n="con.ag_entry">${zh("con.ag_entry")}</span></div><div class="card-b">
<p class="small dim" style="margin:0 0 8px" data-i18n="con.ag_hint">${zh("con.ag_hint")}</p>
<div class="copy-row"><pre class="codebox">CLOUD_CODE_URL=${o}/bili/https://daily-cloudcode-pa.googleapis.com</pre><button class="btn sm copy-btn" data-copy="CLOUD_CODE_URL=${o}/bili/https://daily-cloudcode-pa.googleapis.com"><span data-i18n="common.copy">${zh("common.copy")}</span></button></div>
</div></div>
</section>
</main>
<div id="toast-host" class="toast-host"></div>
<script>${WEB_CLIENT}</script>
</body></html>`;
}
