/*
 * Export my data (#87). The server builds the zip in the background and sends a notification when it is ready:
 * - Settings (config.html): "Download my data" starts an export of your own data (POST /api/user/export); the card
 *   shows its progress and, once ready, a Download link valid for 24 hours.
 * - Users page: admins export a member's data (POST /api/admin/users/{id}/export); the same progress note shows in a
 *   toast, and the download link comes in the notification.
 * Progress comes from the notification socket ("obsidianscout:user-export") with a status poll as a fallback (the
 * socket may be connected to a different server than the one making the export).
 * Classic script: exposes window.UserExport.start(startUrl, statusUrl, button, statusEl).
 */
(function () {
    const POLL_MS = 5000;
    const polls = new Map();

    function t(key, fallback, vars) {
        let s = (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
        if (vars) Object.keys(vars).forEach((k) => { s = s.split(`{${k}}`).join(vars[k]); });
        return s;
    }

    function toast(message, tone) {
        if (window.Obsidianscout && Obsidianscout.showToast) Obsidianscout.showToast(message, tone);
    }

    function headers() {
        const h = { "X-Requested-With": "XMLHttpRequest", "Accept": "application/json" };
        const csrf = window.Obsidianscout && Obsidianscout.getCsrfToken ? Obsidianscout.getCsrfToken() : null;
        if (csrf) h["X-CSRF-Token"] = csrf;
        return h;
    }

    async function call(url, method) {
        const res = await fetch(url, { method: method || "GET", credentials: "same-origin", headers: headers(), cache: "no-store" });
        let body = null;
        try { body = await res.json(); } catch (e) { /* empty */ }
        if (!res.ok) throw new Error((body && (body.error || body.message)) || `${res.status}`);
        return body;
    }

    function size(bytes) {
        if (!bytes) return "";
        if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
        if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
        return `${bytes} B`;
    }

    function time(iso) {
        try { return new Date(iso).toLocaleString([], { hour: "numeric", minute: "2-digit", month: "short", day: "numeric" }); } catch (e) { return iso; }
    }

    /** Fills [el] for a status from the server. */
    function render(el, s) {
        if (!el) return;
        el.hidden = false;
        el.className = "notice mt-6 export-status";
        const next = s.nextAllowedAt && new Date(s.nextAllowedAt) > new Date()
            ? " " + t("export.next_at", "You can start another at {time}.", { time: time(s.nextAllowedAt) }) : "";
        switch (s.status) {
            case "queued":
            case "running":
                el.innerHTML = `<span class="material-symbols-outlined spin" aria-hidden="true">progress_activity</span> ` +
                    Obsidianscout.escapeHtml(t("export.running", "Making your export. You'll get a notification when it's ready; you can leave this page."));
                break;
            case "ready": {
                el.innerHTML = "";
                const text = document.createElement("span");
                text.textContent = t("export.ready", "Ready ({size}). Download it before {time}.", { size: size(s.sizeBytes), time: time(s.expiresAt) }) + next;
                const a = document.createElement("a");
                a.className = "btn btn-sm";
                a.href = s.downloadUrl;
                a.setAttribute("download", "");
                a.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">download</span> ';
                a.appendChild(document.createTextNode(t("export.download", "Download")));
                el.append(text, " ", a);
                break;
            }
            case "failed":
                el.textContent = t("export.failed_job", "The last export failed: {error}", { error: s.error || "" }) + next;
                el.classList.add("error");
                break;
            case "expired":
                el.textContent = t("export.expired", "Your last export has expired.") + next;
                break;
            default:
                if (next) el.textContent = next.trim(); else el.hidden = true;
        }
    }

    function setBusy(button, busy) {
        if (!button) return;
        button.disabled = busy;
    }

    function stopPoll(statusUrl) {
        const p = polls.get(statusUrl);
        if (p) clearTimeout(p);
        polls.delete(statusUrl);
    }

    /** Polls [statusUrl] while the export runs; [onDone] gets the final status. */
    function poll(statusUrl, el, button, onDone) {
        stopPoll(statusUrl);
        const tick = async () => {
            try {
                const s = await call(statusUrl);
                render(el, s);
                if (s.status === "running" || s.status === "queued") {
                    setBusy(button, true);
                    polls.set(statusUrl, setTimeout(tick, POLL_MS));
                    return;
                }
                polls.delete(statusUrl);
                setBusy(button, false);
                if (onDone) onDone(s);
            } catch (e) {
                polls.set(statusUrl, setTimeout(tick, POLL_MS * 2));
            }
        };
        polls.set(statusUrl, setTimeout(tick, POLL_MS));
    }

    async function start(startUrl, statusUrl, button, el) {
        setBusy(button, true);
        try {
            const s = await call(startUrl, "POST");
            render(el, s);
            if (s.status === "running" || s.status === "queued") {
                toast(t("export.started", "Making the export. You'll get a notification when it's ready."), "info");
                poll(statusUrl, el, button, (done) => {
                    if (done.status === "ready" && !el) toast(t("export.ready_toast", "The export is ready. Use the link in the notification to download it."), "success");
                    if (done.status === "failed") toast(done.error || t("export.failed", "Could not export the data"), "error");
                });
            } else {
                setBusy(button, false);
            }
        } catch (err) {
            setBusy(button, false);
            toast(err.message || t("export.failed", "Could not export the data"), "error");
        }
    }

    window.UserExport = { start };

    document.addEventListener("DOMContentLoaded", async () => {
        const btn = document.getElementById("personal-export-data");
        if (!btn) return;
        // The features come with the account, which may have to be fetched first.
        if (window.Obsidianscout && Obsidianscout.getMe) await Obsidianscout.getMe();
        if (window.Obsidianscout && Obsidianscout.hasFeature && !Obsidianscout.hasFeature("user_data_export")) {
            const card = document.getElementById("personal-export-card");
            if (card) card.classList.add("hidden");
            return;
        }
        const el = document.getElementById("personal-export-status");
        const statusUrl = "/api/user/export/status";
        btn.addEventListener("click", () => start("/api/user/export", statusUrl, btn, el));
        // Show where the last export stands (running, ready to download, expired).
        try {
            const s = await call(statusUrl);
            render(el, s);
            if (s.status === "running" || s.status === "queued") {
                setBusy(btn, true);
                poll(statusUrl, el, btn);
            }
        } catch (e) { /* signed out or offline */ }
        // The socket says it finished: refresh at once instead of waiting for the next poll.
        window.addEventListener("obsidianscout:user-export", async () => {
            try {
                const s = await call(statusUrl);
                stopPoll(statusUrl);
                render(el, s);
                setBusy(btn, s.status === "running" || s.status === "queued");
            } catch (e) { /* ignore */ }
        });
        if (location.hash === "#export") {
            const card = document.getElementById("personal-export-card");
            if (card) card.scrollIntoView({ behavior: "smooth", block: "center" });
        }
    });
})();
