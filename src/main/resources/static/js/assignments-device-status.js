/*
 * Assignments page: each scout's last device report (#76) - battery, free storage and unsent entries - while the team
 * has "Show scout device battery and storage" on. Data: GET /api/assignments/device-status. Refreshes every minute.
 */
(function () {
    function t(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    function ago(iso) {
        const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
        if (mins < 1) return t("device.just_now", "just now");
        if (mins < 60) return t("device.minutes_ago", "{n} min ago").replace("{n}", mins);
        return t("device.hours_ago", "{n} h ago").replace("{n}", Math.round(mins / 60));
    }

    function chip(d) {
        const w = d.warning;
        const tone = !w ? "good" : (w.level === "urgent" ? "bad" : "warn");
        const battery = d.batteryPct == null ? "–" : `${d.batteryPct}%${d.charging ? " +" : ""}`;
        const icon = d.charging ? "battery_charging_full" : (w && w.kind === "battery" ? "battery_alert" : "battery_full");
        return `<span class="sf-chip ${tone}" title="${esc(t("device.battery_label", "Battery"))}"><span class="material-symbols-outlined" aria-hidden="true" style="font-size:14px">${icon}</span>${esc(battery)}</span>`;
    }

    async function load() {
        const card = document.getElementById("device-status-card");
        const list = document.getElementById("device-status-list");
        if (!card || !list) return;
        if (window.Obsidianscout && Obsidianscout.hasFeature && !Obsidianscout.hasFeature("device_status")) {
            card.classList.add("hidden");
            return;
        }
        // Users without this page are being redirected away; don't fire a call the server will refuse.
        const me = await Obsidianscout.getMe().catch(() => null);
        if (!me || !Obsidianscout.canUseAdminPage(me.role, "assignments")) return;
        let rows = [];
        try {
            rows = await Obsidianscout.request("/api/assignments/device-status", { timeoutMs: 8000 });
        } catch (e) {
            return;
        }
        if (!Array.isArray(rows) || !rows.length) {
            card.classList.add("hidden");
            return;
        }
        card.classList.remove("hidden");
        list.innerHTML = `<table class="table"><thead><tr>
                <th>${esc(t("device.scout", "Scout"))}</th>
                <th>${esc(t("device.battery_label", "Battery"))}</th>
                <th>${esc(t("device.storage_label", "Free storage"))}</th>
                <th>${esc(t("device.unsent", "Unsent entries"))}</th>
                <th>${esc(t("device.updated", "Updated"))}</th>
            </tr></thead><tbody>${rows.map((d) => `<tr>
                <td>${esc(d.username)} <span class="sf-muted">${esc(d.platform || "")}</span></td>
                <td>${chip(d)}</td>
                <td>${d.freeStorageMb == null ? "–" : `<span class="sf-chip ${d.warning && d.warning.kind === "storage" ? (d.warning.level === "urgent" ? "bad" : "warn") : ""}">${esc(d.freeStorageMb)} MB</span>`}</td>
                <td>${d.pendingEntries ? `<span class="sf-chip warn">${esc(d.pendingEntries)}</span>` : "0"}</td>
                <td class="sf-muted">${esc(ago(d.updatedAt))}</td>
            </tr>`).join("")}</tbody></table>`;
    }

    document.addEventListener("DOMContentLoaded", () => {
        const start = () => (window.Obsidianscout && Obsidianscout.request ? (load(), setInterval(load, 60000)) : setTimeout(start, 100));
        start();
    });
})();
