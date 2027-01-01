/** Batch B browser-side helpers interpolated into WEB_CLIENT as an expression
 *  so client.ts stays under its file-size ceiling. Covers:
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
    var loadOverview = deps.loadOverview;
    var loadDashboardHealth = deps.loadDashboardHealth;

    var OFFLINE_COMPACT_CMD = ".\\stop-bili-proxy.ps1 -CompactDb";
    var lastInFlight = 0;
    var bannerBusy = { splitBrainAck: false, conflictsClear: false, fullVacuum: false };
    var bannerSigs = {};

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

    // A 2xx response can still be truncated or lack the requested operation's
    // receipt. The write may have happened; never replay it automatically.
    function confirmedMaintenance(kind, r) {
        const count = n => Number.isSafeInteger(n) && n >= 0;
        if (!r || r.ok !== true || r.aborted || r.error) return false;
        if (kind === "backup") return typeof r.path === "string" && r.path.trim() !== "" && count(r.bytes) && r.bytes > 0;
        if (kind === "gc") return r.mode === "safe" && count(r.removedSessions) && count(r.zeroRefDeleted);
        if (!count(r.bytesBefore) || !count(r.bytesAfter)) return false;
        if (kind === "vacuum") {
            if (r.vacuumSkippedReason) return r.vacuumed === "none" &&
                (r.vacuumSkippedReason === "in_flight" || r.vacuumSkippedReason === "no_reclaimable_pages");
            return r.vacuumed === "full" && r.vacuumEffective !== false;
        }
        return count(r.contentCompressed) && count(r.blocksCompressed);
    }

    async function requestMaintenance(kind, body) {
        const full = kind === "vacuum";
        const unknown = kind === "backup" ? "ov.ag_backup_unknown" : "ov.ag_maintenance_unknown";
        const actionKey = { backup: "ov.ag_backup_btn", gc: "ov.ag_gc_btn", compact: "ov.ag_compact_btn", vacuum: "ov.ag_vacuum_btn" }[kind];
        const failed = () => toast(t("ov.ag_maintenance_failed", { action: t(actionKey) }), "err");
        try {
            const r = await json(API_ROOT + "/storage/" + (full ? "compact" : kind), {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
                timeoutMs: full ? 300000 : 180000,
            });
            if (confirmedMaintenance(kind, r)) return r;
            if (r?.ok === false || r?.aborted) failed();
            else toast(t(unknown), "err");
        } catch (e) {
            if (e?.status === 409) failed();
            else if (e?.status && e.status < 500) toast(t("ov.ag_maintenance_denied", { status: e.status }), "err");
            else toast(t(unknown), "err");
        }
        return null;
    }

    function observedBytes(n) {
        return Number.isSafeInteger(n) && n >= 0 ? fmtBytes(n) : t("common.none");
    }

    function formatCompactToast(r) {
        const values = {
            c: r.contentCompressed, b: r.blocksCompressed,
            before: fmtBytes(r.bytesBefore), after: fmtBytes(r.bytesAfter),
        };
        if (r.vacuumSkippedReason === "auto_vacuum_disabled" || (r.vacuumEffective === false && r.autoVacuumMode === 0)) {
            return t("ov.ag_compact_ok_av0", { ...values, free: observedBytes(r.freelistBytesAfter) });
        }
        return t("ov.ag_compact_ok", values);
    }

    function bindMaintenance(id, kind, body, question) {
        const btn = $(id);
        if (!btn) return;
        btn.addEventListener("click", async () => {
            if (question && typeof confirm === "function" && !confirm(t(question))) return;
            busy(btn, true);
            try {
                const r = await requestMaintenance(kind, body);
                if (r) {
                    if (kind === "backup") toast(t("ov.ag_backup_ok", { size: fmtBytes(r.bytes), path: r.path }), "ok");
                    else if (kind === "compact") toast(formatCompactToast(r), "ok");
                    else toast(t("ov.ag_gc_ok", {
                        n: r.removedSessions, z: r.zeroRefDeleted,
                        before: observedBytes(r.bytesBefore), after: observedBytes(r.bytesAfter),
                    }), "ok");
                }
                // Read-only refresh also helps reconcile an uncertain write.
                if (kind === "backup") await loadDashboardHealth();
                else await Promise.all([loadOverview(true), loadDashboardHealth()]);
            } finally {
                busy(btn, false);
            }
        });
    }

    async function runFullVacuum(btn) {
        if (bannerBusy.fullVacuum) return false;
        if (lastInFlight > 0) {
            toast(t("ov.ag_vacuum_inflight", { n: String(lastInFlight) }), "err");
            return false;
        }
        if (typeof confirm === "function" && !confirm(t("ov.ag_vacuum_confirm"))) return false;
        return await runBannerAction("fullVacuum", "ag-vacuum-btn", btn, async function () {
            const r = await requestMaintenance("vacuum", { vacuum: "full" });
            if (!r) return false;
            const sizes = { before: fmtBytes(r.bytesBefore), after: fmtBytes(r.bytesAfter) };
            if (r.vacuumSkippedReason === "in_flight") toast(t("ov.ag_vacuum_skipped_inflight", sizes), "err");
            else if (r.vacuumSkippedReason === "no_reclaimable_pages") toast(t("ov.ag_vacuum_skipped_clean", sizes), "ok");
            else toast(t("ov.ag_vacuum_ok", sizes), "ok");
            return true;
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
        isBannerBusy: isBannerBusy,
        shouldRenderBanner: shouldRenderBanner,
        clearBannerSig: clearBannerSig,
        runBannerAction: runBannerAction,
        setLastInFlight: setLastInFlight,
        bindMaintenance: bindMaintenance,
        runFullVacuum: runFullVacuum,
        renderStorageNote: renderStorageNote,
    };
}`;
