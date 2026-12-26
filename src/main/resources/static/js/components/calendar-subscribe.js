/*
 * "Add to calendar" on My Assignments: a private link a calendar app keeps reading, or a one-time file.
 * Server: routes/CalendarRoutes.kt. A link is only made when one of the buttons needs it.
 */
(function () {
    "use strict";
    const t = (key, fallback, values = {}) =>
        Object.entries(values).reduce((s, [k, v]) => s.replaceAll(`{${k}}`, v), Obsidianscout.t(key, fallback));

    /** Google fetches the link from its own servers, so an address only this network can reach won't work there. */
    function isPrivateHost(host) {
        return /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[)/.test(host)
            || !host.includes(".") || /\.(local|lan|internal|home|test|localhost)$/.test(host);
    }

    async function open() {
        const esc = Obsidianscout.escapeHtml;
        const dialog = document.createElement("dialog");
        dialog.className = "app-dialog calendar-dialog";
        dialog.setAttribute("aria-labelledby", "calendar-dialog-title");
        const local = isPrivateHost(window.location.hostname);
        dialog.innerHTML = `
            <h2 class="app-dialog-title" id="calendar-dialog-title">${esc(t("calendar.title", "Add your shifts to a calendar"))}</h2>
            <p>${esc(t("calendar.intro", "Your matches appear as shifts and follow schedule changes. Calendar apps check for updates on their own timing, which can take several hours, so keep an eye on this page during the event."))}</p>
            <p class="notice" data-calendar-status role="status"></p>
            <div class="calendar-choices">
                <button type="button" class="btn" data-calendar="google"${local ? " disabled" : ""}>${esc(t("calendar.google", "Google Calendar"))}</button>
                <button type="button" class="btn" data-calendar="webcal">${esc(t("calendar.apple", "Apple Calendar or Outlook"))}</button>
                <button type="button" class="btn secondary" data-calendar="copy">${esc(t("calendar.copy", "Copy link"))}</button>
                <a class="btn secondary" href="/api/calendar/download" download="scouting-shifts.ics" data-no-soft-nav>${esc(t("calendar.download", "Download once (.ics)"))}</a>
            </div>
            ${local ? `<p class="notice">${esc(t("calendar.google_local", "Google Calendar can't reach this server because its address only works on your network."))}</p>` : ""}
            <input class="app-dialog-input hidden" type="text" readonly aria-label="${esc(t("calendar.link", "Calendar link"))}" />
            <p class="notice">${esc(t("calendar.private", "Anyone with the link can see your shifts, so don't share it."))}
                <button type="button" class="calendar-off hidden" data-calendar="off">${esc(t("calendar.turn_off", "Turn off all my links"))}</button></p>
            <div class="app-dialog-actions"><button type="button" class="btn secondary" data-calendar="close">${esc(t("calendar.close", "Close"))}</button></div>`;
        document.body.appendChild(dialog);
        const status = dialog.querySelector("[data-calendar-status]");
        const field = dialog.querySelector("input");
        const off = dialog.querySelector(".calendar-off");
        let link = "";

        async function refresh() {
            const info = await Obsidianscout.request("/api/calendar/links");
            const parts = [info.shifts ? t("calendar.shifts", "Shifts on your calendar: {count}.", { count: info.shifts })
                : t("calendar.no_shifts", "You have no timed shifts yet. You can subscribe now and they'll appear when you're assigned.")];
            if (info.untimed) parts.push(t("calendar.untimed", "Left out because they have no set time: {count}.", { count: info.untimed }));
            status.textContent = parts.join(" ");
            off.classList.toggle("hidden", info.links === 0);
        }

        async function getLink() {
            if (!link) {
                const made = await Obsidianscout.request("/api/calendar/links", { method: "POST" });
                link = window.location.origin + made.path;
                off.classList.remove("hidden");
            }
            return link;
        }

        const actions = {
            async google() {
                // Opened before the request, while the click still allows a new tab.
                const tab = window.open("", "_blank");
                try {
                    const url = "https://calendar.google.com/calendar/r?cid=" + encodeURIComponent((await getLink()).replace(/^https?:/, "webcal:"));
                    if (tab) { tab.opener = null; tab.location.replace(url); } else window.location.href = url;
                } catch (error) {
                    if (tab) tab.close();
                    throw error;
                }
            },
            async webcal() {
                window.location.href = (await getLink()).replace(/^https?:/, "webcal:");
            },
            async copy() {
                field.value = await getLink();
                field.classList.remove("hidden");
                field.select();
                try {
                    await navigator.clipboard.writeText(link);
                    Obsidianscout.showToast(t("calendar.copied", "Link copied"), "success");
                } catch (_) {
                    Obsidianscout.showToast(t("calendar.copy_by_hand", "Select the link and copy it"), "info");
                }
            },
            async off() {
                const sure = await Obsidianscout.confirmDialog(t("calendar.turn_off_confirm", "Calendars using your links will stop updating. You can add them again with a new link."),
                    { title: t("calendar.turn_off", "Turn off all my links"), confirmText: t("calendar.turn_off_short", "Turn off"), danger: true });
                if (!sure) return;
                await Obsidianscout.request("/api/calendar/links", { method: "DELETE" });
                link = "";
                field.classList.add("hidden");
                await refresh();
            },
            async close() { dialog.close(); }
        };
        dialog.addEventListener("click", async (event) => {
            const button = event.target.closest("[data-calendar]");
            if (!button) return;
            button.disabled = true;
            try {
                await actions[button.dataset.calendar]();
            } catch (error) {
                Obsidianscout.showToast(t("calendar.failed", "Couldn't set up the calendar: {error}", { error: error.message }), "error");
            } finally {
                button.disabled = false;
            }
        });
        dialog.addEventListener("close", () => dialog.remove());
        dialog.showModal();
        refresh().catch(() => { status.textContent = t("calendar.offline", "Connect to the internet to set up a calendar link."); });
    }

    window.CalendarSubscribe = { open, isPrivateHost };
})();
