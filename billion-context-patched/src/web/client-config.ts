/** Browser-only controller. The raw editor and quick controls share one draft.
 * Pricing and upstream have their own baselines, retained across unrelated saves. */
export const WEB_CLIENT_CONFIG = String.raw`function ({
    $, API_ROOT, t, escapeHtml, json, toast, busy, parseConfigDraft,
    hydrateQuickConfig, stripJsoncComments, syncQuickDraft, refreshDirtyFlag, renderRestartBanner, timeAgo
}) {
    let fileSavedSnap = null, pricingSavedSnap = null;
    function sortKeysDeep(x) {
        if (Array.isArray(x)) return x.map(sortKeysDeep);
        if (!record(x)) return x;
        return Object.fromEntries(Object.keys(x).sort().map(k => [k, sortKeysDeep(x[k])]));
    }
    function isFileDraftDirty() {
        return fileSavedSnap !== null && $("cfg-file-edit") && $("cfg-file-edit").value !== fileSavedSnap;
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

    function preservedDraftSuffix(loadRes) {
        var notes = [];
        if (loadRes && loadRes.preservedFileDraft) notes.push(t("cfg.saved_keep_file_draft"));
        if (loadRes && loadRes.preservedPricingDraft) notes.push(t("cfg.saved_keep_pricing_draft"));
        return notes.length > 0 ? "（" + notes.join("；") + "）" : "";
    }

    function markDirty(id, dirty) {
        const card = $(id);
        if (card && card.style) card.style.borderColor = dirty ? "#bf8700" : "";
        const note = card?.querySelector?.(".cfg-dirty-note") ||
            (id === "card-pricing" && $("pricing-fields")?.parentElement?.querySelector?.(".cfg-dirty-note"));
        if (note) note.hidden = !dirty;
    }

    let phase = "idle"; // idle | loading | ready | saving | failed | broken
    let pricingPhase = "idle"; // idle | loading | ready | failed
    let generation = 0;
    let revision, disk = {}, fileBase = {}, pricingBase = {}, networkBase = {};
    let typedRaw = false, networkSnap = "";
    const same = (a, b) => JSON.stringify(sortKeysDeep(a)) === JSON.stringify(sortKeysDeep(b));
    const record = x => !!x && typeof x === "object" && !Array.isArray(x);
    const pricesOf = obj => (obj.billing && obj.billing.prices) || {};
    const ask = msg => typeof confirm === "function" && confirm(msg);
    const canEditPrices = () => phase === "ready" && pricingPhase === "ready";
    const networkFields = () => document.querySelectorAll('input[name="proxy-mode"]');
    function upstreamDraft() {
        const mode = document.querySelector('input[name="proxy-mode"]:checked');
        const field = $("proxy-url");
        return { upstreamProxyMode: mode ? mode.value : "auto", upstreamProxy: field && field.value.trim() || null };
    }
    function upstreamDirty() {
        return Boolean(networkSnap && networkSnap !== JSON.stringify(upstreamDraft()));
    }
    function priceDirty() {
        // A pending reload owns the old, inert rows. Treating those as a new
        // draft would cancel the next fetch and leave the editor locked.
        if (pricingPhase === "loading" || pricingSavedSnap === null) return false;
        syncPricingDraftFromDom();
        return canonPricingModels(pricingModels) !== pricingSavedSnap;
    }
    function hasDraft() {
        return isFileDraftDirty() || priceDirty() || upstreamDirty();
    }
    function refreshDrafts() {
        const file = isFileDraftDirty(), prices = priceDirty(), network = upstreamDirty();
        markDirty("card-quick", file);
        markDirty("card-file", file);
        markDirty("card-pricing", prices);
        if ($("network-unsaved")) $("network-unsaved").hidden = !network;
        if ($("discard-config")) $("discard-config").hidden = !file && !prices && !network;
    }
    function availability() {
        const locked = phase !== "ready";
        const pending = phase === "loading" || phase === "saving";
        // Only the first read has empty editors. Revalidation keeps the last
        // snapshot (including drafts) in place, and failures still expose the path.
        const editors = $("cfg-editors");
        if (editors) {
            editors.hidden = fileSavedSnap === null && (phase === "idle" || phase === "loading");
            editors.setAttribute("aria-busy", String(pending));
        }
        for (const id of ["save-file", "save-upstream", "save-quick", "clear-passthrough", "cfg-file-edit", "proxy-url"]) {
            if ($(id)) $(id).disabled = locked;
        }
        for (const id of ["save-pricing", "pricing-add-model", "pricing-add-btn"]) {
            if ($(id)) $(id).disabled = !canEditPrices();
        }
        for (const id of ["reload-config-disk", "discard-config", "retry-config"]) {
            if ($(id)) $(id).disabled = pending;
        }
        networkFields().forEach(el => { el.disabled = locked; });
        if ($("quick-fields")) $("quick-fields").inert = locked;
        const fields = $("pricing-fields");
        if (fields) {
            fields.inert = !canEditPrices();
            fields.querySelectorAll("input,button").forEach(el => { el.disabled = !canEditPrices(); });
        }
        if ($("pricing-status")) $("pricing-status").textContent =
            pricingPhase === "failed" ? t("cfg.price_failed") : pricingPhase === "loading" ? t("common.loading") : "";
        if ($("retry-pricing")) {
            $("retry-pricing").hidden = pricingPhase !== "failed";
            $("retry-pricing").disabled = locked;
        }
        if ($("retry-config")) $("retry-config").hidden = phase !== "failed" && phase !== "broken";
    }
    function setPhase(next, message) {
        phase = next;
        const box = $("cfg-parse-error");
        if (box) {
            box.hidden = !message;
            box.classList.toggle("show", !!message);
            box.textContent = message || "";
        }
        if ($("cfg-loading")) $("cfg-loading").hidden = next !== "loading";
        availability();
    }

    // Never include arbitrary config names, model IDs or string values in dialogs.
    function conflictLine(path, mine, saved) {
        const prices = { input: "cfg.pricing_input", output: "cfg.pricing_output", cacheRead: "cfg.pricing_cacheread", cacheWrite: "cfg.pricing_cachewrite" };
        let label;
        if (path.length === 4 && path[0] === "billing" && path[1] === "prices" && Object.hasOwn(prices, path[3])
            && [mine, saved].every(v => v === undefined || Number.isFinite(v))) label = prices[path[3]];
        if (path.length === 1 && path[0] === "debug" && [mine, saved].every(v => v === undefined || typeof v === "boolean")) label = "cfg.q_debug";
        if (!label) return;
        const show = v => v === undefined ? t("cfg.unset") : String(v);
        return t("cfg.conflict_values", { field: t(label), saved: show(saved), mine: show(mine) });
    }

    // Three-way merge: an unchanged draft field follows disk, an untouched disk
    // field follows the draft. An array or a deletion is one indivisible edit.
    function mergeDraft(base, mine, saved, prefix = []) {
        const lines = [];
        let hidden = false;
        function combine(a, b, c, path) {
            if (same(b, a)) return c;
            if (same(c, a) || same(b, c)) return b;
            if ((a === undefined || record(a)) && record(b) && record(c)) {
                const out = Object.create(null);
                const get = (o, k) => o && Object.hasOwn(o, k) ? o[k] : undefined;
                for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b), ...Object.keys(c)])) {
                    const v = combine(get(a, k), get(b, k), get(c, k), [...path, k]);
                    if (v !== undefined) out[k] = v;
                }
                return out;
            }
            const line = lines.length < 4 && conflictLine(path, b, c);
            if (line) lines.push(line);
            else hidden = true;
            return b;
        }
        const result = combine(base, mine, saved, prefix);
        if (hidden) lines.push(t("cfg.conflict_other"));
        if (lines.length && !ask(lines.join("\n") + "\n" + t("cfg.confirm_conflict"))) return null;
        return result;
    }
    function configText(cfg) {
        if (typeof cfg.raw === "string") return cfg.raw.replace(/^\uFEFF/, "");
        if (cfg.revision !== "absent" && !(cfg.revision === undefined && cfg.path && record(cfg.providers))) {
            throw new Error("missing configuration file");
        }
        const o = {};
        if (record(cfg.providers) && Object.keys(cfg.providers).length) o.providers = cfg.providers;
        if (cfg.upstreamProxyMode || cfg.upstreamProxy) {
            o.upstreamProxyMode = cfg.upstreamProxyMode || "auto";
            if (cfg.upstreamProxy) o.upstreamProxy = cfg.upstreamProxy;
        }
        if (record(cfg.compress) && Object.keys(cfg.compress).length) o.compress = cfg.compress;
        return JSON.stringify(o, null, 2);
    }
    function showMetadata(cfg) {
        if ($("cfg-path")) $("cfg-path").textContent = cfg.path || t("common.empty");
        if ($("copy-cfg-file")) $("copy-cfg-file").setAttribute("data-copy", cfg.path || "");
        const pt = cfg.passthrough;
        const enabled = !!(pt && pt.enabled);
        if ($("pt-state")) {
            $("pt-state").className = enabled ? "badge ok" : "badge disk";
            $("pt-state").textContent = t(enabled ? "cfg.pt_on" : "cfg.pt_off");
        }
        if ($("pt-source")) $("pt-source").textContent = pt && pt.source ? t(pt.source === "env" ? "sys.pt_env" : "sys.pt_file") : "";
        if ($("clear-passthrough")) $("clear-passthrough").hidden = !enabled || pt.source === "env";
    }
    function showNetwork(cfg) {
        const mode = cfg.upstreamProxyMode || (cfg.upstreamProxy ? "manual" : "auto");
        networkFields().forEach(el => { el.checked = el.value === mode; });
        if ($("proxy-url")) $("proxy-url").value = cfg.upstreamProxy || "";
        networkBase = disk;
        networkSnap = JSON.stringify(upstreamDraft());
    }
    async function networkStatus(ticket) {
        const st = $("up-state");
        if (!st) return;
        try {
            const up = await json(API_ROOT + "/upstream");
            if (ticket !== generation) return;
            if (up.connected === true) { st.className = "badge ok"; st.textContent = "OK" + (up.checkedAt ? " · " + timeAgo(up.checkedAt) : ""); }
            else if (up.connected === false) { st.className = "badge warn"; st.textContent = t("cfg.up_failed"); }
            else { st.className = "badge disk"; st.textContent = t("cfg.untested"); }
        } catch {
            if (ticket === generation) { st.className = "badge warn"; st.textContent = t("cfg.up_failed"); }
        }
    }

    // #4899: per-model billing price editor — GET /__bili/pricing renders one
    // row per model the panel has seen (plus existing override keys); the
    // models.dev registry defaults prefill the placeholders; Save PUTs
    // {billing:{prices}} through the structured config section (hot-applied).
    let pricingModels = [];
    function priceBadge(m) {
        if (m.override) return '<span class="badge ok">' + t("cfg.pricing_src_config") + "</span>";
        if (m.price) return '<span class="badge disk">' + t("cfg.pricing_src_registry") + "</span>";
        return '<span class="badge warn">' + t("cfg.pricing_src_none") + "</span>";
    }
    function priceInput(m, f, label) {
        const ov = m.override && m.override[f] != null ? m.override[f] : "";
        const def = m.price && m.price[f] != null ? m.price[f] : "";
        return '<label><span class="dim small">' + label + '</span>'
            + '<input class="field-input mono" data-f="' + f + '" value="' + escapeHtml(String(ov)) + '" placeholder="' + escapeHtml(String(def !== "" ? def : "—"))
            + '" inputmode="decimal" spellcheck="false"></label>';
    }
    function syncPricingDraftFromDom() {
        const host = $("pricing-fields");
        if (!host) return;
        const rows = host.querySelectorAll(".price-row");
        if (!rows || !rows.length) return;
        const byModel = new Map();
        for (const m of pricingModels) byModel.set(m.model, m);
        rows.forEach((row) => {
            const model = row.getAttribute("data-model") || "";
            const entry = byModel.get(model);
            if (!entry) return;
            const draft = {};
            let hasAny = false;
            for (const f of ["input", "output", "cacheRead", "cacheWrite"]) {
                const el = row.querySelector('[data-f="' + f + '"]');
                if (!el) continue;
                const v = String(el.value || "").trim();
                if (v !== "") {
                    draft[f] = v;
                    hasAny = true;
                }
            }
            entry.override = hasAny ? draft : null;
        });
    }
    function renderPricing() {
        const host = $("pricing-fields");
        if (!host) return;
        if (!pricingModels.length) {
            host.innerHTML = '<span class="dim small">' + t("cfg.pricing_empty") + "</span>";
            refreshDirtyFlag();
            return;
        }
        host.innerHTML = pricingModels.map((m) =>
            '<div class="price-row" data-model="' + escapeHtml(m.model) + '">'
            + '<div class="toolbar price-head"><span class="mono">' + escapeHtml(m.model) + "</span>" + priceBadge(m)
            + '<button class="btn sm" data-del="1" aria-label="' + escapeHtml(t("cfg.pricing_del") + " " + m.model) + '" title="' + escapeHtml(t("cfg.pricing_del")) + '">✕</button></div>'
            + '<div class="price-fields">'
            + priceInput(m, "input", t("cfg.pricing_input"))
            + priceInput(m, "output", t("cfg.pricing_output"))
            + priceInput(m, "cacheRead", t("cfg.pricing_cacheread"))
            + priceInput(m, "cacheWrite", t("cfg.pricing_cachewrite"))
            + "</div></div>").join("");
        refreshDirtyFlag();
    }
    // Move focus synchronously on an explicit edit only. Prefer a field over
    // the next delete button so repeated Enter cannot remove another model.
    function focusPrice(index) {
        const rows = $("pricing-fields").querySelectorAll(".price-row");
        const row = rows[Math.min(index, rows.length - 1)];
        const field = row ? row.querySelector('[data-f="input"]') : $("pricing-add-model");
        field?.focus?.();
    }
    async function loadPricing(ticket) {
        pricingPhase = "loading";
        availability();
        try {
            const data = await json(API_ROOT + "/pricing", { cache: "no-store" });
            if (ticket !== generation) return;
            if (!data || !Array.isArray(data.models)) throw new Error("missing pricing");
            const entries = data.models.filter(m => m.override).map(m => [m.model, m.override]);
            if (revision !== undefined && !same(Object.fromEntries(entries), pricesOf(disk))) throw new Error("inconsistent pricing");
            pricingModels = data.models;
            pricingBase = pricesOf(disk);
            pricingSavedSnap = canonPricingModels(pricingModels);
            renderPricing();
            pricingPhase = "ready";
        } catch {
            if (ticket !== generation) return;
            pricingPhase = "failed";
        } finally {
            if (ticket === generation) availability();
        }
    }

    // Keep the last good DOM and each editor's original baseline on failure.
    // Partial saves never replace another editor's dirty text or pending prices.
    async function refresh(scope, expected) {
        const ticket = ++generation;
        setPhase("loading");
        try {
            const cfg = await json(API_ROOT + "/config", { cache: "no-store" });
            if (!record(cfg) || ((revision !== undefined || cfg.revision !== undefined) &&
                (typeof cfg.revision !== "string" || !cfg.revision))) throw new Error("invalid configuration response");
            showMetadata(cfg);
            if (cfg.parseError) { setPhase("broken", t("cfg.parse_error")); return; }
            const raw = configText(cfg);
            const next = parseConfigDraft(raw);
            if (!record(next)) throw new Error("invalid configuration");
            if (expected && cfg.revision !== undefined && !expected(next)) throw new Error("save not verified");
            const discard = scope === "discard";
            const preservedFileDraft = !discard && scope !== "file" && isFileDraftDirty();
            const preservedPricingDraft = !discard && scope !== "pricing" && priceDirty();
            revision = cfg.revision;
            disk = next;
            if (!preservedFileDraft) {
                const fe = $("cfg-file-edit");
                if (fe) fe.value = raw;
                fileBase = disk;
                typedRaw = false;
                fileSavedSnap = fe ? fe.value : raw;
                hydrateQuickConfig(cfg);
            }
            if (discard || scope === "upstream" || !upstreamDirty()) showNetwork(cfg);
            void networkStatus(ticket);
            if (!preservedPricingDraft) pricingPhase = "loading";
            setPhase("ready");
            refreshDirtyFlag();
            if (!preservedPricingDraft) void loadPricing(ticket);
            return { preservedFileDraft, preservedPricingDraft };
        } catch {
            setPhase("failed", t(expected ? "cfg.unverified" : "cfg.load_failed"));
            if (expected) toast(t("cfg.unverified"), "err");
        }
    }
    async function loadConfig() {
        if (phase === "loading" || phase === "saving") return;
        return refresh("open");
    }

    function readPrices() {
        const prices = Object.create(null);
        $("pricing-fields").querySelectorAll(".price-row").forEach((row) => {
            const model = row.getAttribute("data-model") || "";
            if (!model) return;
            const read = (f) => {
                const el = row.querySelector('[data-f="' + f + '"]');
                const v = el ? String(el.value || "").trim() : "";
                if (v === "") return undefined;
                const n = Number(v);
                if (!isFinite(n) || n < 0) throw new Error(model + ": " + f);
                return n;
            };
            const input = read("input");
            const output = read("output");
            const cacheRead = read("cacheRead");
            const cacheWrite = read("cacheWrite");
            if (input == null && output == null && cacheRead == null && cacheWrite == null) return;
            if (input == null || input <= 0) throw new Error(model + ": input (> 0)");
            const entry = { input };
            if (output != null) entry.output = output;
            if (cacheRead != null) entry.cacheRead = cacheRead;
            if (cacheWrite != null) entry.cacheWrite = cacheWrite;
            prices[model] = entry;
        });
        return prices;
    }

    async function save(btn, scope, payload, expected) {
        if (phase !== "ready") return;
        setPhase("saving");
        busy(btn, true);
        try {
            if (revision !== undefined) payload.revision = revision;
            const res = await json(API_ROOT + "/config", {
                method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
            });
            if (!res || res.ok !== true) throw new Error("invalid save response");
            const loaded = await refresh(scope, expected);
            if (!loaded) return;
            const suffix = preservedDraftSuffix(loaded);
            if (res.restartRequired) {
                const keys = Array.isArray(res.restartKeys) && res.restartKeys.length ? "（" + res.restartKeys.join("、") + "）" : "";
                toast(t("cfg.saved_restart", { keys }) + suffix, "ok");
                renderRestartBanner(true, res.restartKeys);
            } else {
                toast(t(scope === "passthrough" ? "toast.passthrough_cleared" : "cfg.saved") + suffix, "ok");
                renderRestartBanner(false);
            }
        } catch (err) {
            const message = t(err.status === 409 ? "cfg.changed" : err.status === 400 ? "cfg.rejected" : "cfg.unverified");
            setPhase(err.status === 400 ? "ready" : "failed", message);
            toast(message, "err");
        } finally {
            busy(btn, false);
            availability();
        }
    }
    function confirmClear(prices) {
        return Object.keys(prices).length > 0 || !Object.keys(pricesOf(disk)).length || ask(t("cfg.clear_prices"));
    }
    async function saveFile(btn) {
        if (phase !== "ready") return;
        const raw = $("cfg-file-edit").value;
        let mine;
        try { mine = parseConfigDraft(raw); } catch {}
        if (!record(mine)) { toast(t("cfg.invalid_json"), "err"); return; }
        const merged = mergeDraft(fileBase, mine, disk);
        if (!merged || !confirmClear(pricesOf(merged))) return;
        const rebase = !same(mine, merged);
        if (typedRaw && rebase && stripJsoncComments(raw) !== raw && !ask(t("cfg.reformat"))) return;
        const payload = { file: rebase ? JSON.stringify(merged, null, 2) : raw };
        if (!typedRaw && revision !== undefined) payload.preserveComments = true;
        await save(btn, "file", payload, next => same(next, merged));
    }
    async function savePrices(btn) {
        if (!canEditPrices()) return;
        let prices;
        try { prices = readPrices(); }
        catch (e) { toast(t("cfg.pricing_invalid", { msg: e.message }), "err"); return; }
        const merged = mergeDraft(pricingBase, prices, pricesOf(disk), ["billing", "prices"]);
        if (!merged || !confirmClear(merged)) return;
        await save(btn, "pricing", { billing: { prices: merged } }, next => same(pricesOf(next), merged));
    }
    function proxyOf(config) {
        return { upstreamProxy: config.upstreamProxy || null, upstreamProxyMode: config.upstreamProxyMode || (config.upstreamProxy ? "manual" : "auto") };
    }
    async function saveNetwork(btn) {
        if (phase !== "ready") return;
        const merged = mergeDraft(proxyOf(networkBase), upstreamDraft(), proxyOf(disk));
        if (merged) await save(btn, "upstream", merged, next => same(proxyOf(next), merged));
    }
    async function reset(reload) {
        if (phase === "saving" || phase === "loading" || (hasDraft() && !ask(t("cfg.confirm_discard")))) return;
        if (!reload) return refresh("discard");
        const btn = $("reload-config-disk");
        busy(btn, true);
        setPhase("loading");
        try {
            const res = await json(API_ROOT + "/config/reload", {
                method: "POST", headers: { "content-type": "application/json" }, body: "{}"
            });
            if (!res || res.ok !== true) throw new Error("invalid reload response");
            const needsRestart = Boolean(res.configRestartRequired);
            renderRestartBanner(needsRestart);
            if (await refresh("discard")) toast(t(needsRestart ? "cfg.reloaded_restart" : "cfg.reloaded"), "ok");
        } catch {
            setPhase("failed", t("cfg.reload_failed"));
        } finally {
            busy(btn, false);
            availability();
        }
    }
    function bind() {
        function action(id, handler) {
            const el = $(id);
            if (el) el.addEventListener("click", () => handler(el));
        }
        action("reload-config-disk", () => reset(true));
        action("discard-config", () => reset(false));
        action("retry-config", loadConfig);
        action("retry-pricing", () => {
            if (phase === "ready" && pricingPhase === "failed" && (!priceDirty() || ask(t("cfg.discard_prices")))) return loadPricing(generation);
        });
        const file = $("cfg-file-edit");
        if (file) file.addEventListener("input", () => { typedRaw = isFileDraftDirty(); syncQuickDraft(); refreshDirtyFlag(); });
        if ($("proxy-url")) $("proxy-url").addEventListener("input", refreshDirtyFlag);
        networkFields().forEach(el => el.addEventListener("change", refreshDirtyFlag));
        action("save-quick", saveFile);
        action("save-file", saveFile);
        action("save-pricing", savePrices);
        action("save-upstream", saveNetwork);
        action("clear-passthrough", btn => save(btn, "passthrough", { passthrough: null }, next => !next.passthrough));
        const addBtn = $("pricing-add-btn");
        if (addBtn) addBtn.addEventListener("click", () => {
            if (!canEditPrices()) return;
            const inp = $("pricing-add-model");
            const model = inp ? inp.value.trim() : "";
            if (!model) { toast(t("cfg.pricing_add_ph"), "err"); return; }
            if (pricingModels.some((m) => m.model === model)) { toast(t("cfg.pricing_dup"), "err"); return; }
            syncPricingDraftFromDom();
            pricingModels.push({ model, price: null, override: null });
            inp.value = "";
            renderPricing();
            if (document.activeElement === addBtn || document.activeElement === inp) focusPrice(pricingModels.length - 1);
        });
        const pf = $("pricing-fields");
        if (pf) pf.addEventListener("click", (ev) => {
            if (!canEditPrices()) return;
            const del = ev.target && ev.target.closest ? ev.target.closest("[data-del]") : null;
            if (!del) return;
            const row = del.closest(".price-row");
            if (!row) return;
            const model = row.getAttribute("data-model") || "";
            syncPricingDraftFromDom();
            const index = document.activeElement === del ? pricingModels.findIndex(m => m.model === model) : -1;
            pricingModels = pricingModels.filter((m) => m.model !== model);
            renderPricing();
            if (index >= 0 && (document.activeElement === document.body || document.activeElement === del)) focusPrice(index);
        });
        if (pf) pf.addEventListener("input", refreshDirtyFlag);
        window.addEventListener("beforeunload", ev => {
            if (hasDraft()) { ev.preventDefault(); ev.returnValue = ""; }
        });
        availability();
    }
    function allowQuickEdit(raw) {
        return phase === "ready" && (!typedRaw || stripJsoncComments(raw) === raw || ask(t("cfg.confirm_quick")));
    }
    return { bind, loadConfig, refreshDrafts, allowQuickEdit };
}`;
