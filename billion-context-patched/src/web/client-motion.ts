import { MOTION } from "./motion.js";

/** Runs inside the dashboard IIFE. Pointer feedback never commits an action.
 * Native clicks, focus and scrolling stay in charge of the interaction. */
export const WEB_CLIENT_MOTION = String.raw`function ($) {
    let press = null;
    function release() {
        if (!press) return;
        press.element.removeAttribute("data-pressed");
        press = null;
    }
    function begin(event, key) {
        const element = event.target?.closest?.(
            "button:not(.col-resize), a[href], summary, label.check, .modes label, #quick-fields label, tr[title], tr.proj-group-row"
        );
        if (!element || element.matches(":disabled, [aria-disabled=true]") || element.closest("[inert]")) return;
        if (element.querySelector("input:disabled") || (key === " " && element.tagName === "A")) return;
        if (element.tagName === "LABEL" && !element.querySelector("input[type=checkbox], input[type=radio]")) return;
        // The first route may differ from the server's default selection.
        // Enable transitions only after a real interaction.
        if (!document.documentElement.hasAttribute("data-interactive")) document.documentElement.setAttribute("data-interactive", "");
        release();
        press = { element, key, pointer: event.pointerId };
        element.setAttribute("data-pressed", "");
    }
    document.addEventListener("pointerdown", event => {
        if (event.isPrimary !== false && event.button === 0) begin(event, null);
    }, true);
    for (const name of ["pointerup", "pointercancel", "lostpointercapture", "pointerout"]) {
        document.addEventListener(name, event => {
            if (!press || press.pointer !== event.pointerId) return;
            if (name === "pointerout" && press.element.contains(event.relatedTarget)) return;
            release();
        }, true);
    }
    document.addEventListener("keydown", event => {
        if (event.key === "Escape") release();
        if (!event.repeat && !event.altKey && !event.metaKey && !event.ctrlKey &&
            (event.key === " " || event.key === "Enter")) begin(event, event.key);
    }, true);
    document.addEventListener("keyup", event => { if (press?.key === event.key) release(); }, true);
    document.addEventListener("focusout", event => { if (press?.key && press.element.contains(event.target)) release(); });
    window.addEventListener("blur", release);

    // Expiry is independent of CSS. Repeating the same outcome reverses its
    // exit in place, while a distinct error keeps its own reading time.
    const notices = new Map();
    function remove(key) {
        const entry = notices.get(key);
        if (!entry) return;
        clearTimeout(entry.leave);
        clearTimeout(entry.end);
        entry.el.remove();
        notices.delete(key);
    }
    function clearPage() {
        release();
        for (const key of notices.keys()) remove(key);
    }
    window.addEventListener("hashchange", clearPage);
    window.addEventListener("pagehide", clearPage);
    return function toast(message, kind) {
        const host = $("toast-host");
        if (!host) return;
        const level = kind === "err" ? "err" : "ok";
        const key = level + ":" + message;
        let entry = notices.get(key);
        if (entry) {
            clearTimeout(entry.leave);
            clearTimeout(entry.end);
            entry.el.classList.remove("leaving");
        } else {
            const el = document.createElement("div");
            el.className = "toast " + level;
            el.textContent = message;
            host.appendChild(el);
            entry = { el };
            notices.set(key, entry);
        }
        entry.leave = setTimeout(() => entry.el.classList.add("leaving"), ${MOTION.notice - MOTION.exit});
        entry.end = setTimeout(() => remove(key), ${MOTION.notice});
    };
}`;
