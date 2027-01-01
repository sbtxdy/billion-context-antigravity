import { MOTION } from "./motion.js";

/** Shared by all dashboard copy buttons, including reports fetched on demand.
 *  Embedded into the browser IIFE once, with no dependency on server state. */
export const WEB_CLIENT_COPY = String.raw`function (t, toast) {
    let sequence = 0;
    let clearFeedback = null;

    let hint = null;

    // A previous confirmation may expire while the next permission prompt is open.
    // Its timers never cancel the current request or clear the manual copy field.
    function stopHintTimers() {
        clearTimeout(hint.leave);
        clearTimeout(hint.remove);
    }
    function clearHint() {
        if (!hint) return;
        stopHintTimers();
        hint.tip.remove();
        hint.button.classList.remove("copied");
        hint = null;
    }
    function reset(nextButton) {
        sequence++;
        if (clearFeedback) clearFeedback();
        clearFeedback = null;
        if (hint && hint.button !== nextButton) clearHint();
    }
    window.addEventListener("hashchange", () => reset());
    window.addEventListener("pagehide", () => reset());

    function copied(button) {
        const r = button.getBoundingClientRect();
        if (hint) {
            stopHintTimers();
            hint.tip.classList.remove("leaving");
        } else {
            const tip = document.createElement("span");
            tip.className = "copied-hint";
            tip.setAttribute("role", "status");
            tip.textContent = t("common.copied_hint");
            document.body.appendChild(tip);
            hint = { button, tip };
        }
        button.classList.add("copied");
        const { tip } = hint;
        let x = r.left + r.width / 2;
        let y = r.top - 38;
        // When a toolbar wraps below its card title, use the free space on
        // that title row instead of covering its text. Only measure on copy.
        const title = button.closest?.(".card-h")?.firstElementChild;
        if (title && !title.contains(button)) {
            const label = title.getBoundingClientRect();
            if (label.bottom <= r.top && label.bottom > y && x - tip.offsetWidth / 2 < label.right) {
                x = label.right + 8 + tip.offsetWidth / 2;
                y = label.top + (label.height - tip.offsetHeight) / 2;
            }
        }
        tip.style.left = Math.max(60, Math.min(window.innerWidth - 60, x)) + "px";
        tip.style.top = Math.max(4, y) + "px";
        hint.leave = setTimeout(() => tip.classList.add("leaving"), ${MOTION.copy - MOTION.exit});
        hint.remove = setTimeout(clearHint, ${MOTION.copy});
    }

    function unavailable() {
        clearHint();
        toast(t("common.copy_unavailable"), "err");
    }
    function manual(text, button) {
        clearHint();
        const panel = document.createElement("section");
        panel.id = "copy-manual";
        panel.className = "card";
        panel.setAttribute("role", "region");
        panel.setAttribute("aria-labelledby", "copy-manual-label");
        const label = document.createElement("label");
        label.id = "copy-manual-label";
        label.htmlFor = "copy-manual-text";
        label.textContent = t("common.copy_manual");
        const field = document.createElement("textarea");
        field.id = label.htmlFor;
        field.className = "field-input mono";
        field.rows = 4;
        field.spellcheck = false;
        field.readOnly = true;
        field.autocomplete = "off";
        field.value = text;
        const close = document.createElement("button");
        close.type = "button";
        close.className = "btn sm";
        close.textContent = t("common.copy_close");
        const dismiss = () => {
            reset();
            if (button.isConnected !== false) button.focus();
        };
        close.addEventListener("click", dismiss);
        panel.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            dismiss();
        });
        panel.appendChild(label);
        panel.appendChild(field);
        panel.appendChild(close);
        document.body.appendChild(panel);
        const checkSource = () => {
            if (button.isConnected === false || button.closest("[hidden]")) reset();
        };
        document.addEventListener("click", checkSource);
        clearFeedback = () => {
            document.removeEventListener("click", checkSource);
            field.value = "";
            panel.remove();
        };
        field.focus?.();
        field.select();
    }

    function legacyCopy(text) {
        const field = document.createElement("textarea");
        field.value = text;
        field.readOnly = true;
        field.style.position = "fixed";
        field.style.opacity = "0";
        document.body.appendChild(field);
        const previous = document.activeElement;
        try {
            field.focus?.({ preventScroll: true });
            field.select();
            return document.execCommand("copy") === true;
        } catch {
            return false;
        } finally {
            field.remove();
            previous?.focus?.({ preventScroll: true });
        }
    }

    return async function copyText(source, button) {
        reset(button);
        const owner = sequence;
        const route = location.hash;
        const active = () => owner === sequence && route === location.hash &&
            button.isConnected !== false && !button.closest?.("[hidden]");
        let text = source;
        if (typeof source === "function") {
            const request = typeof AbortController === "function" ? new AbortController() : null;
            clearFeedback = () => request?.abort();
            try {
                text = await source(request?.signal);
            } catch {
                if (active()) unavailable();
                return false;
            } finally {
                if (owner === sequence) clearFeedback = null;
            }
        }
        if (!active()) return false;
        if (typeof text !== "string" || !text) {
            unavailable();
            return false;
        }
        let ok = false;
        let timer, stopWaiting;
        try {
            if (navigator.clipboard?.writeText) {
                // A permission prompt may remain pending indefinitely. Do not issue
                // a second write when the first one has an unknown outcome.
                const pending = new Promise(resolve => {
                    stopWaiting = () => resolve(false);
                    clearFeedback = stopWaiting;
                    timer = setTimeout(stopWaiting, 10000);
                });
                ok = await Promise.race([navigator.clipboard.writeText(text).then(() => true), pending]);
            } else ok = legacyCopy(text);
        } catch {
            if (active()) ok = legacyCopy(text);
        } finally {
            clearTimeout(timer);
            if (clearFeedback === stopWaiting) clearFeedback = null;
        }
        if (!active()) return false;
        if (ok) copied(button);
        else manual(text, button);
        return ok;
    };
}`;
