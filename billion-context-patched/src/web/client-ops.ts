/** Batch B browser-side helpers interpolated into WEB_CLIENT as an expression
 *  so client.ts stays under its file-size ceiling. Covers:
 *  - Config draft preservation across partial saves + pricing dirty tracking
 *  - Banner action in-flight locks + render signature deduplication
 *  - Storage auto_vacuum=0 disclosure, offline -CompactDb copy guidance, and idle full VACUUM */
export const WEB_CLIENT_OPS_HELPER = String.raw`function (deps) {
    "use strict";
    var $ = deps.$;
    var escapeHtml = deps.escapeHtml;
    var fmtBytes = deps.fmtBytes;
    var t = deps.t;
    var busy = deps.busy;
    var json = deps.json;
    var toast = deps.toast;
    var API_ROOT = deps.API_ROOT;
    var parseConfigDraft = deps.parseConfigDraft;
    var sortKeysDeep = deps.sortKeysDeep;
    var renderRestartBanner = deps.renderRestartBanner;
    var loadOverview = deps.loadOverview;
    var loadDashboardHealth = deps.loadDashboardHealth;

    var OFFLINE_COMPACT_CMD = ".\\stop-bili-proxy.ps1 -CompactDb";
    var fileSavedSnap = null;
    var pricingSavedSnap = null;
    var lastInFlight = 0;
    var bannerBusy = { splitBrainAck: false, conflictsClear: false, fullVacuum: false };
    var bannerSigs = {};

    function canonCfgText(s) {
        try { return JSON.stringify(sortKeysDeep(parseConfigDraft(s))); }
        catch (_) { return "\u0000" + String(s || ""); }
    }

    function canonPricingModels(models) {
        var list = Array.isArray(models) ? models : [];
        return JSON.stringify(list.map(function (m) {
            var ov = m && m.override ? m.override : null;
            var norm = function (k) { return ov && ov[k] != null && String(ov[k]).trim() !== "" ? String(ov[k]).trim() : ""; };
            return {
                model: String((m && m.model) || ""),
                input: norm("input"),
                output: norm("output"),
                cacheRead: norm("cacheRead"),
                cacheWrite: norm("cacheWrite"),
            };
        }));
    }

    function setFileSavedSnap(val) {
        fileSavedSnap = val === null || val === undefined ? null : String(val);
    }

    function isFileDraftDirty() {
        var el = $("cfg-file-edit");
        return Boolean(el && fileSavedSnap !== null && canonCfgText(el.value) !== canonCfgText(fileSavedSnap));
    }

    function setPricingSavedSnap(models) {
        pricingSavedSnap = canonPricingModels(models);
    }

    function resetPricingSnap() {
        pricingSavedSnap = null;
        var card = $("card-pricing");
        if (card && card.style) card.style.borderColor = "";
        var pf = $("pricing-fields");
        var note = (pf && pf.parentElement && pf.parentElement.querySelector && pf.parentElement.querySelector(".cfg-dirty-note"))
            || (card && card.querySelector && card.querySelector(".cfg-dirty-note"));
        if (note) note.hidden = true;
    }

    function preservedDraftSuffix(loadRes) {
        var notes = [];
        if (loadRes && loadRes.preservedFileDraft) notes.push(t("cfg.saved_keep_file_draft"));
        if (loadRes && loadRes.preservedPricingDraft) notes.push(t("cfg.saved_keep_pricing_draft"));
        return notes.length > 0 ? "（" + notes.join("；") + "）" : "";
    }

    function isPricingDraftDirty(models, syncDomFn) {
        if (typeof syncDomFn === "function") syncDomFn();
        return pricingSavedSnap !== null && canonPricingModels(models) !== pricingSavedSnap;
    }

    function refreshPricingDirtyFlag(models, syncDomFn) {
        var dirty = isPricingDraftDirty(models, syncDomFn);
        var card = $("card-pricing");
        if (card && card.style) card.style.borderColor = dirty ? "#bf8700" : "";
        var pf = $("pricing-fields");
        var note = (pf && pf.parentElement && pf.parentElement.querySelector && pf.parentElement.querySelector(".cfg-dirty-note"))
            || (card && card.querySelector && card.querySelector(".cfg-dirty-note"));
        if (note) note.hidden = !dirty;
        return dirty;
    }

    function refreshAllDirtyFlags(models, syncDomFn) {
        var dirty = isFileDraftDirty();
        ["card-quick", "card-file"].forEach(function (id) {
            var c = $(id);
            if (!c) return;
            if (c.style) c.style.borderColor = dirty ? "#bf8700" : "";
            var n = c.querySelector ? c.querySelector(".cfg-dirty-note") : null;
            if (n) n.hidden = !dirty;
        });
        refreshPricingDirtyFlag(models, syncDomFn);
        return dirty;
    }

    async function putCfg(btn, payload, opts, loadConfigFn) {
        busy(btn, true);
        try {
            var res = await json(API_ROOT + "/config", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(payload),
            });
            var loadRes = await loadConfigFn(opts);
            var suffix = preservedDraftSuffix(loadRes);
            if (res && res.restartRequired) {
                var keys = Array.isArray(res.restartKeys) && res.restartKeys.length > 0 ? "（" + res.restartKeys.join("、") + "）" : "";
                toast("配置已保存，修改项" + keys + "需重启代理后生效" + suffix, "ok");
                renderRestartBanner(true, res.restartKeys);
            } else {
                toast(t("cfg.saved") + suffix, "ok");
                renderRestartBanner(false);
            }
            return true;
        } catch (e) {
            toast(e.message, "err");
            return false;
        } finally {
            busy(btn, false);
        }
    }

    function isBannerBusy(key) {
        return Boolean(bannerBusy[key]);
    }

    function shouldRenderBanner(key, sig, el, busyKey) {
        if (busyKey && bannerBusy[busyKey]) return false;
        if (el && !el.hidden && el.innerHTML && bannerSigs[key] === sig) return false;
        bannerSigs[key] = sig;
        return true;
    }

    function clearBannerSig(key) {
        delete bannerSigs[key];
    }

    async function runBannerAction(busyKey, btnId, fallbackBtn, actionFn, afterFn) {
        if (bannerBusy[busyKey]) return false;
        bannerBusy[busyKey] = true;
        var b0 = $(btnId) || fallbackBtn;
        if (b0) busy(b0, true);
        var ok = false;
        try {
            var res = await actionFn();
            ok = res !== false;
            return ok;
        } finally {
            bannerBusy[busyKey] = false;
            var b1 = $(btnId) || fallbackBtn;
            if (b1) busy(b1, false);
            if (ok && typeof afterFn === "function") {
                try { await afterFn(); } catch (_) {}
            }
        }
    }

    function setLastInFlight(n) {
        var v = Number(n);
        lastInFlight = isFinite(v) && v > 0 ? Math.floor(v) : 0;
    }

    function formatCompactToast(r) {
        var c = String((r && r.contentCompressed) || 0);
        var b = String((r && r.blocksCompressed) || 0);
        var before = fmtBytes(r && r.bytesBefore);
        var after = fmtBytes(r && r.bytesAfter);
        if (r && (r.vacuumSkippedReason === "auto_vacuum_disabled" || (r.vacuumEffective === false && r.autoVacuumMode === 0))) {
            return t("ov.ag_compact_ok_av0", { c: c, b: b, before: before, after: after, free: fmtBytes(r.freelistBytesAfter) });
        }
        return t("ov.ag_compact_ok", { c: c, b: b, before: before, after: after });
    }

    async function runFullVacuum(btn) {
        if (bannerBusy.fullVacuum) return false;
        if (lastInFlight > 0) {
            toast(t("ov.ag_vacuum_inflight", { n: String(lastInFlight) }), "err");
            return false;
        }
        if (typeof confirm === "function" && !confirm(t("ov.ag_vacuum_confirm"))) return false;
        return await runBannerAction("fullVacuum", "ag-vacuum-btn", btn, async function () {
            try {
                var r = await json(API_ROOT + "/storage/compact", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ vacuum: "full" }),
                    timeoutMs: 300000,
                });
                var before = fmtBytes(r && r.bytesBefore);
                var after = fmtBytes(r && r.bytesAfter);
                if (r && r.vacuumSkippedReason === "in_flight") {
                    toast(t("ov.ag_vacuum_skipped_inflight", { before: before, after: after }), "err");
                } else if (r && r.vacuumSkippedReason === "no_reclaimable_pages") {
                    toast(t("ov.ag_vacuum_skipped_clean", { before: before, after: after }), "ok");
                } else {
                    toast(t("ov.ag_vacuum_ok", { before: before, after: after }), "ok");
                }
                return true;
            } catch (e) {
                toast(t("toast.failed", { msg: e.message }), "err");
                return false;
            }
        }, function () {
            return Promise.all([loadOverview(true), loadDashboardHealth()]);
        });
    }

    function renderStorageNote(sg) {
        var noteEl = $("ag-health-storage-note");
        if (!noteEl) return;
        if (!sg || typeof sg.autoVacuum !== "number") {
            noteEl.hidden = true;
            if (noteEl.classList) noteEl.classList.remove("warn");
            noteEl.innerHTML = "";
            clearBannerSig("storageNote");
            return;
        }
        var dbBytes = Number(sg.dbBytes || 0);
        var freelistBytes = Number(sg.freelistBytes || 0);
        var freelistPct = dbBytes > 0 ? Math.min(100, Math.round((freelistBytes / dbBytes) * 100)) : 0;
        var av0 = sg.autoVacuum === 0;
        var highWater = dbBytes >= 536870912 || freelistBytes >= 67108864 || (freelistBytes >= 16777216 && freelistPct >= 15);
        if (!av0 && freelistBytes < 16777216) {
            noteEl.hidden = true;
            if (noteEl.classList) noteEl.classList.remove("warn");
            noteEl.innerHTML = "";
            clearBannerSig("storageNote");
            return;
        }
        var sig = String(sg.autoVacuum) + "|" + String(highWater ? 1 : 0) + "|" + fmtBytes(freelistBytes) + "|" + String(freelistPct);
        if (!shouldRenderBanner("storageNote", sig, noteEl, "fullVacuum")) return;
        noteEl.hidden = false;
        if (noteEl.classList) noteEl.classList.toggle("warn", Boolean(av0 && highWater));
        var badge = av0 && highWater ? '<span class="badge warn">' + escapeHtml(t("ov.ag_shrink_recommended")) + "</span> " : "";
        var desc = av0
            ? t(highWater ? "ov.ag_av0_warn" : "ov.ag_av0_note", { free: fmtBytes(freelistBytes), pct: String(freelistPct) })
            : t("ov.ag_av_freelist_note", { free: fmtBytes(freelistBytes), pct: String(freelistPct) });
        noteEl.innerHTML = "<div>" + badge + escapeHtml(desc) + "</div>"
            + '<div class="ag-storage-actions">'
            + '<code class="ag-cmd">' + escapeHtml(OFFLINE_COMPACT_CMD) + "</code>"
            + '<button type="button" class="btn sm copy-btn" data-copy="' + escapeHtml(OFFLINE_COMPACT_CMD) + '">' + escapeHtml(t("ov.ag_copy_offline_cmd")) + "</button>"
            + '<button type="button" id="ag-vacuum-btn" class="btn sm">' + escapeHtml(t("ov.ag_vacuum_btn")) + "</button>"
            + "</div>";
        var vacBtn = $("ag-vacuum-btn");
        if (vacBtn) {
            if (bannerBusy.fullVacuum) busy(vacBtn, true);
            vacBtn.addEventListener("click", function () { void runFullVacuum(vacBtn); });
        }
    }

    return {
        canonCfgText: canonCfgText,
        setFileSavedSnap: setFileSavedSnap,
        isFileDraftDirty: isFileDraftDirty,
        setPricingSavedSnap: setPricingSavedSnap,
        resetPricingSnap: resetPricingSnap,
        preservedDraftSuffix: preservedDraftSuffix,
        isPricingDraftDirty: isPricingDraftDirty,
        refreshPricingDirtyFlag: refreshPricingDirtyFlag,
        refreshAllDirtyFlags: refreshAllDirtyFlags,
        putCfg: putCfg,
        isBannerBusy: isBannerBusy,
        shouldRenderBanner: shouldRenderBanner,
        clearBannerSig: clearBannerSig,
        runBannerAction: runBannerAction,
        setLastInFlight: setLastInFlight,
        formatCompactToast: formatCompactToast,
        runFullVacuum: runFullVacuum,
        renderStorageNote: renderStorageNote,
    };
}`;
