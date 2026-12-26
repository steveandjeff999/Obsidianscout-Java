/**
 * Component Toast Module - ObsidianScout
 * Non-blocking floating toast notification messages with haptic feedback and auto-dismiss.
 */

import { triggerHaptic } from '../utilities/haptics.js';
import { setButtonLoading } from '../base/http.js';

export const toastRootId = "toast-root";

/** [link] ({ href, text }) adds a link that opens in a new tab, and keeps the toast up long enough to use it. */
export function showToast(message, tone = "info", link = null) {
    let root = document.getElementById(toastRootId);
    if (!root) {
        root = document.createElement("div");
        root.id = toastRootId;
        document.body.appendChild(root);
    }
    const toast = document.createElement("div");
    toast.className = `toast ${tone}`;
    toast.textContent = message;
    if (link) {
        const anchor = document.createElement("a");
        anchor.className = "toast-link";
        anchor.href = link.href;
        anchor.target = "_blank";
        anchor.rel = "noopener";
        anchor.textContent = link.text;
        toast.append(" ", anchor);
    }
    root.appendChild(toast);
    try {
        document.dispatchEvent(new CustomEvent("obsidianscout:toast", { detail: { message, tone } }));
    } catch (e) {}
    setTimeout(() => {
        toast.remove();
    }, link ? 12000 : 2800);

    if (tone === "success") {
        triggerHaptic("success");
    } else if (tone === "error") {
        triggerHaptic("error");
        try {
            document.querySelectorAll('button[data-loading="true"], button.is-loading, input[type="submit"][data-loading="true"]').forEach((btn) => {
                setButtonLoading(btn, false);
            });
        } catch (e) {}
    } else if (tone === "warning") {
        triggerHaptic("warning");
        try {
            document.querySelectorAll('button[data-loading="true"], button.is-loading, input[type="submit"][data-loading="true"]').forEach((btn) => {
                setButtonLoading(btn, false);
            });
        } catch (e) {}
    }
}
