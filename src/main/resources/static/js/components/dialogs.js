/**
 * Dialogs Module - ObsidianScout
 * In-page replacements for the browser's confirm(), alert() and prompt(), and the "Undo" message shown after minor
 * deletions. Every dialog returns a promise: true/false for a confirmation, the text or null for a prompt.
 */

import { triggerHaptic } from '../utilities/haptics.js';

const UNDO_MS = 7000;

function t(key, fallback) {
    const app = window.Obsidianscout;
    return app && typeof app.t === "function" ? app.t(key, fallback) : fallback;
}

let dialogCount = 0;
/** Dialogs wait for each other, as the browser's own did. */
let queue = Promise.resolve();

function enqueue(open) {
    const result = queue.then(open);
    queue = result.catch(() => {});
    return result;
}

function button(className, text) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = className;
    el.textContent = text;
    return el;
}

function openDialog({ kind, message, title, confirmText, cancelText, danger, value, placeholder }) {
    return new Promise((resolve) => {
        const id = `app-dialog-${++dialogCount}`;
        const previousFocus = document.activeElement;
        // <dialog> keeps focus inside and stacks above dialogs that are already open.
        const dialog = document.createElement("dialog");
        dialog.className = `app-dialog${danger ? " is-danger" : ""}`;
        dialog.dataset.kind = kind;
        dialog.setAttribute("role", kind === "prompt" ? "dialog" : "alertdialog");
        dialog.setAttribute("aria-describedby", `${id}-message`);

        const form = document.createElement("form");
        form.method = "dialog";
        if (title) {
            const heading = document.createElement("h2");
            heading.id = `${id}-title`;
            heading.className = "app-dialog-title";
            heading.textContent = title;
            dialog.setAttribute("aria-labelledby", heading.id);
            form.appendChild(heading);
        } else {
            dialog.setAttribute("aria-label", t("dialog.label", "Message"));
        }

        const text = document.createElement(kind === "prompt" ? "label" : "p");
        text.id = `${id}-message`;
        text.className = "app-dialog-message";
        text.textContent = String(message ?? "");
        form.appendChild(text);

        let input = null;
        if (kind === "prompt") {
            input = document.createElement("input");
            input.type = "text";
            input.id = `${id}-input`;
            input.className = "app-dialog-input";
            input.value = value == null ? "" : String(value);
            input.autocomplete = "off";
            if (placeholder) input.placeholder = placeholder;
            text.htmlFor = input.id;
            form.appendChild(input);
        }

        const actions = document.createElement("div");
        actions.className = "app-dialog-actions";
        const accept = button(`btn ${danger ? "danger" : ""}`.trim(), confirmText || t("dialog.ok", "OK"));
        accept.type = "submit";
        accept.dataset.dialogAccept = "";
        let cancel = null;
        if (kind !== "alert") {
            cancel = button("btn secondary", cancelText || t("dialog.cancel", "Cancel"));
            cancel.dataset.dialogCancel = "";
            actions.appendChild(cancel);
        }
        actions.appendChild(accept);
        form.appendChild(actions);
        dialog.appendChild(form);

        let done = false;
        const finish = (accepted) => {
            if (done) return;
            done = true;
            if (dialog.open) dialog.close();
            dialog.remove();
            if (previousFocus && previousFocus.isConnected && typeof previousFocus.focus === "function") {
                previousFocus.focus({ preventScroll: true });
            }
            if (kind === "prompt") resolve(accepted ? input.value : null);
            else resolve(kind === "alert" ? undefined : accepted);
        };
        // Pages listen for clicks and keys on the document; the dialog's own must not reach them.
        ["click", "keydown", "submit"].forEach((type) => dialog.addEventListener(type, (event) => event.stopPropagation()));
        form.addEventListener("submit", (event) => { event.preventDefault(); finish(true); });
        dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(false); });
        dialog.addEventListener("close", () => finish(false));
        dialog.addEventListener("click", (event) => { if (event.target === dialog) finish(false); });
        if (cancel) cancel.addEventListener("click", () => finish(false));

        document.body.appendChild(dialog);
        dialog.showModal();
        if (danger) triggerHaptic("warning");
        // Enter must not delete anything by accident.
        const first = input || (danger && cancel) || accept;
        first.focus();
        if (input) input.select();
    });
}

/** Asks a yes/no question. `danger` styles it for deletions and starts on Cancel. */
export function confirmDialog(message, options = {}) {
    return enqueue(() => openDialog({ ...options, kind: "confirm", message }));
}

export function alertDialog(message, options = {}) {
    return enqueue(() => openDialog({ ...options, kind: "alert", message }));
}

/** Asks for a line of text; null when cancelled. */
export function promptDialog(message, value = "", options = {}) {
    return enqueue(() => openDialog({ ...options, kind: "prompt", message, value }));
}

let activeUndo = null;

/**
 * Says something was removed, with an Undo button. `undo` puts it back. `commit` is for removals that only happen
 * once Undo is no longer offered: it runs when the message goes away, including when the page is left.
 */
export function showUndoToast(message, { undo, commit = null, duration = UNDO_MS } = {}) {
    if (activeUndo) activeUndo.close();
    const toast = document.createElement("div");
    toast.className = "undo-toast";
    toast.setAttribute("role", "status");
    const text = document.createElement("span");
    text.textContent = message;
    const undoButton = button("undo-toast-button", t("dialog.undo", "Undo"));
    toast.append(text, undoButton);
    document.body.appendChild(toast);

    let settled = false;
    let timer = null;
    const settle = (action) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("pagehide", close);
        window.removeEventListener("obsidianscout:pagechange", close);
        toast.remove();
        if (activeUndo === handle) activeUndo = null;
        if (action) action();
    };
    const close = () => settle(commit);
    const start = () => { clearTimeout(timer); timer = setTimeout(close, duration); };
    const handle = { close };
    activeUndo = handle;
    undoButton.addEventListener("click", (event) => {
        event.stopPropagation();
        settle(undo);
    });
    // Reading or reaching for the button should not race the clock.
    toast.addEventListener("pointerenter", () => clearTimeout(timer));
    toast.addEventListener("pointerleave", start);
    undoButton.addEventListener("focus", () => clearTimeout(timer));
    undoButton.addEventListener("blur", start);
    window.addEventListener("pagehide", close);
    window.addEventListener("obsidianscout:pagechange", close);
    start();
    return handle;
}

/**
 * Clears a scouting form and offers Undo. `fields` are the form config's fields, `clear` empties them, `after` redraws
 * anything computed from them, and `context` names what is being scouted: once the scout has moved to another team or
 * match, undoing would put these answers on the wrong robot.
 */
export function clearFormWithUndo({ fields, root, clear, after = () => {}, context = () => "" }) {
    const ids = new Set((fields || []).map((field) => field && field.id).filter(Boolean));
    const saved = [...root.querySelectorAll("input, select, textarea")]
        .filter((el) => el.type !== "file" && (ids.has(el.name) || el.classList.contains("robot-role-checkbox")))
        .map((el) => ({ el, value: el.value, checked: el.checked, image: el.closest(".image-upload-field-container") }));
    const before = context();
    clear();
    after();
    showUndoToast(t("dialog.form_cleared", "Form cleared"), {
        undo: () => {
            if (context() !== before) {
                window.Obsidianscout.showToast(t("dialog.undo_moved_on", "You have moved to another entry, so the form was not restored."), "warning");
                return;
            }
            saved.forEach(({ el, value, checked, image }) => {
                if (!el.isConnected) return;
                if (image && typeof image.updateImage === "function") {
                    image.updateImage(value || null);
                    return;
                }
                const toggles = el.type === "checkbox" || el.type === "radio";
                if (toggles) el.checked = checked;
                else el.value = value;
                if (toggles && !checked) return;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
            });
            after();
        }
    });
}
