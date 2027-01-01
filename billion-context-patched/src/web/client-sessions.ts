/** The dashboard embeds the client inline. Keep one request owner for the list:
 * user navigation wins over polling, even during the search debounce interval. */
export const WEB_CLIENT_SESSIONS_HELPER = String.raw`function ({ $, t, json, API_ROOT, wave48, sessionRow }) {
    const SES_PAGE_SIZE = 50;
    const facets = ["ses-protocol", "ses-client", "ses-state", "ses-kind"];
    // Only a successful response becomes the displayed snapshot. The pending
    // query and its page are independent of that last confirmed page.
    let snapshot = null;
    let state = { kind: "idle", page: 1 };
    let searchTimer;
    let scrollTop = 0;

    function cancel() {
        clearTimeout(searchTimer);
        if (state.controller) state.controller.abort();
    }
    function leave() {
        scrollTop = window.scrollY || 0;
        cancel();
        state = { kind: "idle", page: state.page };
    }
    function reflect() {
        const pending = state.kind === "loading" || state.kind === "debouncing";
        const failed = state.kind === "failed";
        // Never offer another query's rows or count under new controls.
        const show = Boolean(snapshot && snapshot.url === sessionListUrl(snapshot.page));
        const feedback = $("ses-feedback");
        if (feedback) {
            feedback.hidden = !failed && !(pending && !state.background);
            feedback.textContent = failed ? t(show ? "ses.stale" : "ses.failed") : pending ? t("common.loading") : "";
        }
        const retry = $("ses-retry");
        if (retry) retry.hidden = !failed;
        for (const id of ["ses-results", "ses-count"]) {
            const el = $(id);
            if (el) el.hidden = !show;
        }
        const hint = $("ses-empty-hint");
        if (hint) hint.hidden = !show || !snapshot.hiddenEmpty;
        const list = $("ses-results");
        if (list) list.setAttribute("aria-busy", String(pending));
        const pager = $("ses-pager");
        if (pager) pager.hidden = !show || snapshot.pages < 2;
        const prev = $("ses-prev"), next = $("ses-next");
        if (prev) prev.disabled = !show || (pending && !state.background) || snapshot.page <= 1;
        if (next) next.disabled = !show || (pending && !state.background) || snapshot.page >= snapshot.pages;
        const label = $("ses-page-label");
        if (label && show) label.textContent = t("ses.page_label", { page: snapshot.page, pages: snapshot.pages });
    }
    function restorePosition(id, top) {
        const links = $("sessions-body").querySelectorAll("a.slink");
        const href = id && "#/session/" + encodeURIComponent(id);
        const match = href ? Array.from(links).find(link => link.getAttribute("href") === href) : links[0];
        if (!match) return;
        if (typeof window.scrollTo === "function") window.scrollTo(0, top);
        match.focus({ preventScroll: true });
        const rect = match.getBoundingClientRect();
        const bar = document.querySelector(".topbar");
        if (rect.top < (bar ? bar.offsetHeight : 0) || rect.bottom > window.innerHeight)
            match.scrollIntoView({ block: "center" });
    }
    async function request(page, background = false, returnTo = null) {
        cancel();
        const op = { kind: "loading", page, background, controller: typeof AbortController === "function" ? new AbortController() : null };
        state = op;
        const url = sessionListUrl(page);
        const focusBefore = document.activeElement;
        reflect();
        try {
            const data = await json(url, op.controller ? { signal: op.controller.signal } : {});
            if (state !== op) return;
            if (!data || !Array.isArray(data.sessions)) throw new Error("sessions");
            const total = typeof data.total === "number" ? data.total : data.sessions.length;
            const pages = Math.max(1, Math.ceil(total / SES_PAGE_SIZE));
            if (page > pages) return request(pages, background, returnTo);
            updateFacetOptions(data);
            // A hidden detail link loses focus asynchronously. Check before
            // replacing rows so we can distinguish that blur from a new focus.
            const keepFocus = document.activeElement === focusBefore || document.activeElement === document.body;
            const turned = snapshot && page !== snapshot.page && snapshot.url === sessionListUrl(snapshot.page);
            snapshot = { ...data, url, total, pages, page, unfilteredTotal: data.unfilteredTotal ?? total };
            renderSessionTable();
            state = { kind: total ? "ready" : "empty", page };
            reflect();
            if (keepFocus && returnTo) restorePosition(returnTo, scrollTop);
            else if (keepFocus && turned) restorePosition(null, 0);
        } catch (e) {
            if (state !== op) return;
            state = { kind: "failed", page };
            reflect();
        }
    }
    function open(returnTo) {
        return request(state.page, false, returnTo);
    }
    async function poll() {
        if (state.kind === "loading" || state.kind === "debouncing" || state.page !== 1 || hasActiveFilters()) return;
        await request(1, true);
    }
    function bind() {
        const search = $("ses-search");
        if (search) {
            search.addEventListener("input", () => {
                cancel();
                state = { kind: "debouncing", page: 1 };
                reflect();
                searchTimer = setTimeout(() => request(1), 300);
            });
            search.addEventListener("keydown", ev => {
                if (ev.key === "Enter" && !ev.isComposing) { ev.preventDefault(); void request(1); }
            });
        }
        const retry = () => request(state.page);
        $("ses-refresh")?.addEventListener("click", retry);
        $("ses-retry")?.addEventListener("click", retry);
        for (const id of facets) $(id)?.addEventListener("change", () => request(1));
        $("ses-reset-filters")?.addEventListener("click", resetSessionFilters);
        wave48.bindGroupToggle($("ses-group-project"), renderSessionTable);
        $("ses-prev")?.addEventListener("click", () => request(Math.max(1, snapshot.page - 1)));
        $("ses-next")?.addEventListener("click", () => request(Math.min(snapshot.pages, snapshot.page + 1)));
    }
    function resetSessionFilters() {
        for (const id of ["ses-search", ...facets]) { const el = $(id); if (el) el.value = ""; }
        return request(1);
    }
    function sessionListUrl(page) {
        const input = $("ses-search");
        const q = ((input && input.value) || "").trim();
        const protocol = filterValue("ses-protocol");
        const client = filterValue("ses-client");
        const state = filterValue("ses-state");
        const kind = filterValue("ses-kind");
        return API_ROOT + "/sessions?page=" + page + "&pageSize=" + SES_PAGE_SIZE +
            (q ? "&q=" + encodeURIComponent(q) : "") +
            (protocol ? "&protocol=" + encodeURIComponent(protocol) : "") +
            (client ? "&client=" + encodeURIComponent(client) : "") +
            (state ? "&state=" + encodeURIComponent(state) : "") +
            (kind ? "&kind=" + encodeURIComponent(kind) : "");
    }
    function filterValue(id) {
        const el = $(id);
        return ((el && el.value) || "").trim();
    }
    function facetLabel(kind, value) {
        if (kind === "protocol") return value === "unknown" ? t("ses.filter_unknown") : value;
        return value;
    }
    function fillFacet(id, values, allLabel, kind) {
        const sel = $(id);
        if (!sel) return;
        const active = sel.value || "";
        const frag = document.createDocumentFragment ? document.createDocumentFragment() : document.createElement("div");
        const all = document.createElement("option");
        all.value = "";
        all.textContent = allLabel;
        frag.appendChild(all);
        values.forEach((value) => {
            const opt = document.createElement("option");
            opt.value = value;
            opt.textContent = facetLabel(kind, value);
            frag.appendChild(opt);
        });
        sel.textContent = "";
        sel.appendChild(frag);
        if (active) sel.value = active;
        if (active && sel.value !== active) {
            const stale = document.createElement("option");
            stale.value = active;
            stale.textContent = facetLabel(kind, active);
            sel.appendChild(stale);
            sel.value = active;
        }
    }
    function updateFacetOptions(d) {
        fillFacet("ses-protocol", Array.isArray(d.protocols) ? d.protocols : [], t("ses.filter_all"), "protocol");
        fillFacet("ses-client", Array.isArray(d.clients) ? d.clients : [], t("ses.filter_all_clients"), "client");
    }
    function hasActiveFilters() {
        const q = (($("ses-search") && $("ses-search").value) || "").trim();
        return Boolean(q || filterValue("ses-protocol") || filterValue("ses-client") || filterValue("ses-state") || filterValue("ses-kind"));
    }
    // Capture the live control at render time, not at request start. A user
    // may have tabbed elsewhere while a poll was pending. Session rows carry
    // their ID in title; project names (including "") are separate opaque keys.
    function replaceRows(tb, render) {
        const control = document.activeElement;
        const row = control?.closest?.("tr");
        if (!row || row.parentElement !== tb) return render();
        const project = row.getAttribute("data-project-group");
        const selector = project !== null ? ".proj-group-toggle" : control.tagName === "BUTTON" ? ".child-toggle" : "a.slink";
        render();
        if (document.activeElement !== document.body) return;
        const next = Array.from(tb.children).find(candidate => project !== null
            ? candidate.getAttribute("data-project-group") === project
            : row.title && candidate.title === row.title);
        next?.querySelector(selector)?.focus({ preventScroll: true });
    }

    const expandedParents = new Set();
    function appendFamily(tb, root, kids) {
        const tr = sessionRow(root, false);
        const open = expandedParents.has(root.id);
        if (kids.length) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "child-toggle";
            btn.setAttribute("aria-expanded", String(open));
            btn.textContent = (open ? "▾ " : "▸ ") + t("ses.children_toggle", { n: kids.length });
            btn.addEventListener("click", ev => {
                ev.preventDefault();
                ev.stopPropagation();
                if (open) expandedParents.delete(root.id);
                else expandedParents.add(root.id);
                renderSessionTable();
            });
            tr.firstElementChild?.appendChild(btn);
        }
        tb.appendChild(tr);
        if (open) kids.forEach(child => {
            const childRow = sessionRow(child, false);
            childRow.classList.add("child-row");
            tb.appendChild(childRow);
        });
    }
    function renderSessionTable() {
        if (!snapshot) return;
        const tb = $("sessions-body");
        replaceRows(tb, () => renderSessionRows(tb));
    }
    function renderSessionRows(tb) {
        const { sessions: rows, total: sesTotal, unfilteredTotal: sesUnfilteredTotal, hiddenEmpty: hiddenEmptyN } = snapshot;
        $("ses-count").textContent = hasActiveFilters() ? t("ses.filtered_count", { shown: sesTotal, total: sesUnfilteredTotal }) : t("ses.count", { count: sesTotal });
        const heEl = $("ses-empty-hint");
        if (heEl) { if (hiddenEmptyN > 0) { heEl.hidden = false; heEl.textContent = t("ses.empty_hidden", { n: hiddenEmptyN }); } else { heEl.hidden = true; heEl.textContent = ""; } }
        tb.innerHTML = "";
        if (!rows.length) {
            const filtered = hasActiveFilters();
            const message = filtered ? t("ses.no_matches") : t("ses.empty");
            const action = filtered
                ? '<button id="ses-empty-reset" type="button" class="btn sm">' + t("ses.reset_filters") + '</button>'
                : '<span>' + t("ses.empty_hint") + '</span><br><a class="btn sm" href="#/connect">' + t("nav.connect") + '</a>';
            tb.innerHTML = '<tr><td colspan="13"><div class="empty"><strong>' + message + '</strong><br>' + action + '</div></td></tr>';
            if (filtered) $("ses-empty-reset")?.addEventListener("click", resetSessionFilters);
            return;
        }
        if (wave48.isGrouped()) return wave48.renderGrouped(tb, rows, filterValue("ses-kind") === "child", appendFamily, renderSessionTable);
        if (filterValue("ses-kind") === "child") { rows.forEach((s) => tb.appendChild(sessionRow(s, false))); return; }
        const byId = new Map(rows.map((s) => [s.id, s])), kidsByParent = new Map(), topRows = [], seen = new Set();
        rows.forEach((s) => {
            if (s.parentSessionId && s.parentSessionId !== s.id && byId.has(s.parentSessionId)) { const l = kidsByParent.get(s.parentSessionId) || []; l.push(s); kidsByParent.set(s.parentSessionId, l); }
            else topRows.push(s);
        });
        const collectDesc = (rootId) => {
            const out = [], q = [...(kidsByParent.get(rootId) || [])];
            while (q.length) { const cur = q.shift(); if (seen.has(cur.id)) continue; seen.add(cur.id); out.push(cur); const sub = kidsByParent.get(cur.id); if (sub) q.push(...sub); }
            return out;
        };
        const appendParent = (s) => {
            if (seen.has(s.id)) return; seen.add(s.id);
            appendFamily(tb, s, collectDesc(s.id));
        };
        topRows.forEach(appendParent); rows.forEach(appendParent);
    }
    return { open, poll, bind, leave, replaceRows };
}`;
