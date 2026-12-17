import { GEMINI_LONG_CONTEXT_MULTIPLIER, GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS } from "../billing.js";

/** Wave 4.8 browser-side helpers interpolated into WEB_CLIENT as an expression
 *  so client.ts stays under its line ceiling and tsup's AST minifier handles
 *  the template slot cleanly. Every dynamic label/name/count is HTML-escaped. */
export const WEB_CLIENT_WAVE48_HELPER = String.raw`function (deps) {
    "use strict";
    var escapeHtml = deps.escapeHtml;
    var fmtW = deps.fmtW;
    var t = deps.t;
    var STORAGE_KEY = "bili_ses_group_project";
    var SESS_COLS = 13;
    var DEFAULT_LONG_CTX_THRESHOLD = ${GEMINI_LONG_CONTEXT_THRESHOLD_TOKENS};
    var DEFAULT_LONG_CTX_MULTIPLIER = ${GEMINI_LONG_CONTEXT_MULTIPLIER};
    var grouped = false;
    var collapsedProjects = new Set();

    try {
        if (typeof localStorage !== "undefined" && localStorage.getItem(STORAGE_KEY) === "1") {
            grouped = true;
        }
    } catch (_) {}

    function safeLevel(level) {
        return level === "critical" ? "critical" : level === "warn" ? "warn" : "ok";
    }

    function levelRank(level) {
        return level === "critical" ? 2 : level === "warn" ? 1 : 0;
    }

    function levelLabel(level) {
        if (level === "critical") return t("det.headroom_critical");
        if (level === "warn") return t("det.headroom_warn");
        return t("det.headroom_ok");
    }

    function tierLabel(tier) {
        return tier === "840k" ? t("det.headroom_tier_840k") : t("det.headroom_tier_512k");
    }

    function fmtExtraUsd(n) {
        var num = Number(n);
        if (!isFinite(num) || !(num > 0)) return "";
        return "+$" + num.toFixed(4);
    }

    function longTierInfo(hr, cliff) {
        var lc = hr && hr.longContextTier;
        if (!lc || typeof lc !== "object") return null;
        var thr = Number(lc.thresholdTokens);
        if (!isFinite(thr) || !(thr > 0)) thr = DEFAULT_LONG_CTX_THRESHOLD;
        var mult = Number(lc.multiplier);
        if (!isFinite(mult) || !(mult > 1)) mult = DEFAULT_LONG_CTX_MULTIPLIER;
        var safeCliff = isFinite(cliff) && cliff > 0 ? cliff : 512000;
        var pct = Math.min(99, Math.max(1, (thr / safeCliff) * 100)).toFixed(1);
        var crossed = Number(lc.crossedTurns);
        crossed = isFinite(crossed) && crossed > 0 ? Math.round(crossed) : 0;
        var total = Number(lc.totalObservedTurns);
        total = isFinite(total) && total > 0 ? Math.round(total) : 0;
        var peak = Number(lc.peakInputTokens);
        peak = isFinite(peak) && peak > 0 ? Math.round(peak) : 0;
        return {
            thr: thr,
            mult: mult,
            pct: pct,
            over: Boolean(lc.currentOverThreshold),
            crossed: crossed,
            total: Math.max(crossed, total),
            peak: peak,
            extra: fmtExtraUsd(lc.estimatedExtraUsd),
        };
    }

    function projectTagHtml(s) {
        if (!s || typeof s.projectName !== "string" || !s.projectName) return "";
        var tip = escapeHtml(t("ses.project_tag_tip", { name: s.projectName }));
        return ' <span class="badge proj-tag" title="' + tip + '">' + escapeHtml(s.projectName) + "</span>";
    }

    function listHeadroomHtml(s) {
        if (!s || !s.nativeHeadroom) return "";
        var hr = s.nativeHeadroom;
        var cur = Number(hr.currentTokens) || 0;
        if (!(cur > 0)) return "";
        var lvl = safeLevel(hr.level);
        var pctNum = Number(hr.utilizationPct) || 0;
        var pctStr = pctNum.toFixed(1);
        var barW = Math.max(0, Math.min(100, pctNum)).toFixed(1);
        var over = Number(hr.overflowTokens) || 0;
        var rem = Number(hr.remainingTokens) || 0;
        var cliff = Number(hr.cliffTokens) || 512000;
        var lcInfo = longTierInfo(hr, cliff);
        var tipText = t("ses.headroom_tip", {
            cliff: fmtW(cliff),
            tier: tierLabel(hr.tier),
            cur: fmtW(cur),
            pct: pctStr,
            rem: fmtW(rem),
        });
        var miniTickHtml = "";
        if (lcInfo) {
            miniTickHtml = '<span class="hr-mini-tick-200k" style="left:' + lcInfo.pct + '%" aria-hidden="true"></span>';
            var lcTip = lcInfo.crossed > 0
                ? (lcInfo.extra
                    ? t("ses.headroom_200k_tip_crossed_priced", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult, crossed: lcInfo.crossed, total: lcInfo.total, extra: lcInfo.extra })
                    : t("ses.headroom_200k_tip_crossed", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult, crossed: lcInfo.crossed, total: lcInfo.total }))
                : lcInfo.over
                    ? t("ses.headroom_200k_tip_over", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult, over: fmtW(Math.max(0, cur - lcInfo.thr)) })
                    : t("ses.headroom_200k_tip_below", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult, rem: fmtW(Math.max(0, lcInfo.thr - cur)) });
            tipText += " · " + lcTip;
        }
        var tip = escapeHtml(tipText);
        var badge = over > 0
            ? t("ses.headroom_over_badge", { over: fmtW(over) })
            : t("ses.headroom_badge", { rem: fmtW(rem) });
        return '<div class="hr-list-wrap" title="' + tip + '">'
            + '<span class="hr-mini-track"><span class="hr-mini-fill hr-' + lvl + '" style="width:' + barW + '%"></span>' + miniTickHtml + "</span>"
            + '<span class="hr-list-pill hr-' + lvl + '">' + escapeHtml(badge) + "</span></div>";
    }

    function detailHeadroomHtml(d) {
        if (!d || !d.nativeHeadroom) return "";
        var hr = d.nativeHeadroom;
        var lvl = safeLevel(hr.level);
        var cur = Number(hr.currentTokens) || 0;
        var cliff = Number(hr.cliffTokens) || 512000;
        var rem = Number(hr.remainingTokens) || 0;
        var over = Number(hr.overflowTokens) || 0;
        var pctNum = Number(hr.utilizationPct) || 0;
        var pctStr = pctNum.toFixed(1);
        var barW = Math.max(0, Math.min(100, pctNum)).toFixed(1);
        var lcInfo = longTierInfo(hr, cliff);
        var summary = over > 0
            ? t("det.headroom_over", { over: fmtW(over), cur: fmtW(cur), cliff: fmtW(cliff), pct: pctStr })
            : t("det.headroom_summary", { cur: fmtW(cur), cliff: fmtW(cliff), pct: pctStr, rem: fmtW(rem) });
        var hint = lvl === "critical"
            ? t("det.headroom_hint_critical")
            : lvl === "warn"
                ? t("det.headroom_hint_warn")
                : t("det.headroom_hint_ok");
        var tierBadgeHtml = "";
        var tierTickHtml = "";
        var tierNoteHtml = "";
        if (lcInfo) {
            if (lcInfo.over) {
                tierBadgeHtml = '<span class="hr-badge hr-tier-badge">' + escapeHtml(t("det.headroom_200k_badge", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult })) + "</span>";
            }
            var tickTip = t("det.headroom_200k_tick", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult });
            tierTickHtml = '<span class="hr-tick hr-tick-200k" style="left:' + lcInfo.pct + '%" title="' + escapeHtml(tickTip) + '"></span>';
            var tierNote = lcInfo.crossed > 0
                ? (lcInfo.extra
                    ? t("det.headroom_200k_crossed_priced", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult, crossed: lcInfo.crossed, total: lcInfo.total, peak: fmtW(lcInfo.peak), extra: lcInfo.extra })
                    : t("det.headroom_200k_crossed", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult, crossed: lcInfo.crossed, total: lcInfo.total, peak: fmtW(lcInfo.peak) }))
                : lcInfo.over
                    ? t("det.headroom_200k_over", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult, over: fmtW(Math.max(0, cur - lcInfo.thr)) })
                    : t("det.headroom_200k_below", { thr: fmtW(lcInfo.thr), mult: lcInfo.mult, rem: fmtW(Math.max(0, lcInfo.thr - cur)) });
            tierNoteHtml = '<div class="hr-tier-note' + (lcInfo.crossed > 0 || lcInfo.over ? " is-crossed" : "") + '">' + escapeHtml(tierNote) + "</div>";
        }
        return '<div class="headroom-banner hr-' + lvl + '" id="det-headroom-bar" role="region" aria-label="' + escapeHtml(t("det.headroom_title")) + '">'
            + '<div class="hr-head"><div class="hr-title-group">'
            + '<span class="hr-title">' + escapeHtml(t("det.headroom_title")) + "</span>"
            + '<span class="badge proto">' + escapeHtml(tierLabel(hr.tier)) + "</span>"
            + '<span class="hr-badge hr-' + lvl + '">' + escapeHtml(levelLabel(lvl)) + "</span>"
            + tierBadgeHtml
            + '</div><span class="hr-summary">' + escapeHtml(summary) + "</span></div>"
            + '<div class="hr-track"><div class="hr-fill hr-' + lvl + '" style="width:' + barW + '%"></div>'
            + tierTickHtml
            + '<span class="hr-tick hr-tick-warn" aria-hidden="true"></span>'
            + '<span class="hr-tick hr-tick-crit" aria-hidden="true"></span></div>'
            + '<div class="hr-hint">' + escapeHtml(hint) + "</div>"
            + tierNoteHtml + "</div>";
    }

    function syncToggleBtn(btn) {
        if (!btn) return;
        if (typeof btn.setAttribute === "function") btn.setAttribute("aria-pressed", grouped ? "true" : "false");
        if (btn.classList) {
            if (grouped) btn.classList.add("active");
            else btn.classList.remove("active");
        }
    }

    function bindGroupToggle(btn, reRender) {
        if (!btn) return;
        syncToggleBtn(btn);
        btn.addEventListener("click", function () {
            grouped = !grouped;
            try {
                if (typeof localStorage !== "undefined") {
                    if (grouped) localStorage.setItem(STORAGE_KEY, "1");
                    else localStorage.removeItem(STORAGE_KEY);
                }
            } catch (_) {}
            syncToggleBtn(btn);
            reRender();
        });
    }

    function isGrouped() {
        return grouped;
    }

    function renderGrouped(tb, rows, childOnly, sessionRow, expandedParents, reRender) {
        var entries = [];
        if (childOnly) {
            rows.forEach(function (s) { entries.push({ root: s, kids: [] }); });
        } else {
            var byId = new Map(rows.map(function (s) { return [s.id, s]; }));
            var kidsByParent = new Map();
            var topRows = [];
            var seen = new Set();
            rows.forEach(function (s) {
                if (s.parentSessionId && s.parentSessionId !== s.id && byId.has(s.parentSessionId)) {
                    var list = kidsByParent.get(s.parentSessionId) || [];
                    list.push(s);
                    kidsByParent.set(s.parentSessionId, list);
                } else {
                    topRows.push(s);
                }
            });
            var collectDesc = function (rootId) {
                var out = [];
                var q = (kidsByParent.get(rootId) || []).slice();
                while (q.length) {
                    var cur = q.shift();
                    if (seen.has(cur.id)) continue;
                    seen.add(cur.id);
                    out.push(cur);
                    var sub = kidsByParent.get(cur.id);
                    if (sub) Array.prototype.push.apply(q, sub);
                }
                return out;
            };
            var pushRoot = function (s) {
                if (seen.has(s.id)) return;
                seen.add(s.id);
                entries.push({ root: s, kids: collectDesc(s.id) });
            };
            topRows.forEach(pushRoot);
            rows.forEach(pushRoot);
        }

        var groupMap = new Map();
        var namedOrder = [];
        entries.forEach(function (entry) {
            var key = typeof entry.root.projectName === "string" && entry.root.projectName ? entry.root.projectName : "";
            if (!key && entry.kids.length > 0) {
                for (var i = 0; i < entry.kids.length; i++) {
                    var kp = entry.kids[i].projectName;
                    if (typeof kp === "string" && kp) { key = kp; break; }
                }
            }
            var grp = groupMap.get(key);
            if (!grp) {
                grp = { key: key, entries: [], totalCount: 0, maxLevel: "ok", maxPct: 0 };
                groupMap.set(key, grp);
                if (key) namedOrder.push(key);
            }
            grp.entries.push(entry);
            var members = [entry.root].concat(entry.kids);
            grp.totalCount += members.length;
            members.forEach(function (m) {
                if (!m || !m.nativeHeadroom) return;
                var lvl = safeLevel(m.nativeHeadroom.level);
                if (levelRank(lvl) > levelRank(grp.maxLevel)) grp.maxLevel = lvl;
                var pct = Number(m.nativeHeadroom.utilizationPct) || 0;
                if (pct > grp.maxPct) grp.maxPct = pct;
            });
        });

        var orderedKeys = namedOrder.slice();
        if (groupMap.has("")) orderedKeys.push("");

        orderedKeys.forEach(function (key) {
            var grp = groupMap.get(key);
            var collapsed = collapsedProjects.has(key);
            var label = key ? key : t("ses.project_uncategorized");
            var headerTr = document.createElement("tr");
            headerTr.className = "proj-group-row";
            headerTr.setAttribute("data-project-group", key);
            var countHtml = '<span class="badge disk proj-group-count">' + escapeHtml(t("ses.project_group_count", { n: grp.totalCount })) + "</span>";
            var peakHtml = '<span class="hr-badge hr-' + grp.maxLevel + '">'
                + escapeHtml(levelLabel(grp.maxLevel)) + " · "
                + escapeHtml(t("ses.project_group_max_headroom", { pct: grp.maxPct.toFixed(1) })) + "</span>";
            headerTr.innerHTML = '<td class="proj-group-cell" colspan="' + SESS_COLS + '"><div class="proj-group-head">'
                + '<button type="button" class="proj-group-toggle" aria-expanded="' + (collapsed ? "false" : "true") + '">'
                + '<span class="proj-chevron">' + (collapsed ? "▸" : "▾") + "</span>"
                + '<span class="proj-group-name' + (key ? "" : " dim") + '">' + escapeHtml(label) + "</span></button>"
                + countHtml + peakHtml + "</div></td>";
            headerTr.addEventListener("click", function (ev) {
                if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
                if (collapsedProjects.has(key)) collapsedProjects.delete(key);
                else collapsedProjects.add(key);
                reRender();
            });
            tb.appendChild(headerTr);

            if (collapsed) return;
            grp.entries.forEach(function (entry) {
                var rtr = sessionRow(entry.root, false);
                if (entry.kids.length > 0) {
                    var open = expandedParents.has(entry.root.id);
                    var btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "child-toggle";
                    btn.textContent = (open ? "▾ " : "▸ ") + t("ses.children_toggle", { n: entry.kids.length });
                    btn.addEventListener("click", function (ev) {
                        if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
                        if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
                        if (open) expandedParents.delete(entry.root.id);
                        else expandedParents.add(entry.root.id);
                        reRender();
                    });
                    if (rtr.firstElementChild) rtr.firstElementChild.appendChild(btn);
                }
                tb.appendChild(rtr);
                if (entry.kids.length > 0 && expandedParents.has(entry.root.id)) {
                    entry.kids.forEach(function (c) {
                        var ctr = sessionRow(c, false);
                        ctr.classList.add("child-row");
                        tb.appendChild(ctr);
                    });
                }
            });
        });
    }

    return {
        projectTagHtml: projectTagHtml,
        listHeadroomHtml: listHeadroomHtml,
        detailHeadroomHtml: detailHeadroomHtml,
        bindGroupToggle: bindGroupToggle,
        isGrouped: isGrouped,
        renderGrouped: renderGrouped,
    };
}`;
