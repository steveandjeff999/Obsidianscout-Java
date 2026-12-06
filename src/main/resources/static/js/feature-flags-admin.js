/*
 * Feature flags panel on Server Management (#84). Superadmins set each flag to Off, Some teams, A share of teams
 * or On. Data: GET /api/admin/feature-flags, PUT /api/admin/feature-flags/{key} (config/FeatureFlags.kt).
 */
(function () {
    function t(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }
    function esc(value) {
        return Obsidianscout.escapeHtml(value == null ? "" : String(value));
    }

    const STATE_LABELS = {
        off: ["flags.state_off", "Off"],
        teams: ["flags.state_teams", "Some teams"],
        percent: ["flags.state_percent", "A share of teams"],
        on: ["flags.state_on", "On"]
    };

    function teamsToText(teams) {
        return (teams || []).map((tm) => (tm.program === "FTC" ? `FTC ${tm.teamNumber}` : String(tm.teamNumber))).join(", ");
    }

    function textToTeams(text) {
        return String(text || "").split(/[,\s]+/).reduce((out, token, i, all) => {
            if (!token) return out;
            if (/^ftc$/i.test(token)) return out;
            const n = parseInt(token, 10);
            if (!Number.isFinite(n) || n <= 0) return out;
            const prev = i > 0 ? all[i - 1] : "";
            out.push({ teamNumber: n, program: /^ftc$/i.test(prev) ? "FTC" : "FRC" });
            return out;
        }, []);
    }

    function render(container, flags) {
        if (!flags.length) {
            container.innerHTML = `<p class="notice">${esc(t("flags.none", "No flags."))}</p>`;
            return;
        }
        container.innerHTML = flags.map((flag) => {
            const options = Object.keys(STATE_LABELS).map((state) =>
                `<option value="${state}" ${flag.state === state ? "selected" : ""}>${esc(t(STATE_LABELS[state][0], STATE_LABELS[state][1]))}</option>`
            ).join("");
            const updated = flag.updatedAt ? `${esc(t("flags.updated_by", "Changed by"))} ${esc(flag.updatedBy || "?")}, ${esc(new Date(flag.updatedAt).toLocaleString())}` : esc(t("flags.default_note", "Using the built-in default"));
            const expiry = flag.expired
                ? `<span style="color: var(--danger); font-weight: 600;">${esc(t("flags.expired", "Expired"))} ${esc(flag.expiresOn)}</span>`
                : `${esc(t("flags.expires", "Remove after"))} ${esc(flag.expiresOn)}`;
            return `
                <div class="card soft feature-flag-row" data-key="${esc(flag.key)}" style="margin-bottom: 10px; padding: 12px; background: var(--surface-2);">
                    <div style="display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-start; justify-content: space-between;">
                        <div style="flex: 1; min-width: 240px;">
                            <code style="font-weight: 700;">${esc(flag.key)}</code>
                            <div style="margin-top: 4px;">${esc(flag.description)}</div>
                            <div style="font-size: 12px; color: var(--muted); margin-top: 4px;">
                                ${esc(t("flags.default", "Default"))}: ${esc(t(STATE_LABELS[flag.defaultState]?.[0] || "", flag.defaultState))} · ${expiry} · ${updated}
                            </div>
                        </div>
                        <div style="display: flex; flex-direction: column; gap: 6px; min-width: 220px;">
                            <select class="flag-state" aria-label="${esc(t("flags.state", "State"))}">${options}</select>
                            <input type="text" class="flag-teams ${flag.state === "teams" ? "" : "hidden"}" placeholder="${esc(t("flags.teams_placeholder", "Team numbers, e.g. 254, 1678, FTC 16091"))}" value="${esc(teamsToText(flag.teams))}" />
                            <label class="flag-percent-wrap ${flag.state === "percent" ? "" : "hidden"}" style="display: flex; align-items: center; gap: 8px;">
                                <input type="range" class="flag-percent" min="0" max="100" step="5" value="${Number(flag.percent) || 0}" />
                                <span class="flag-percent-value">${Number(flag.percent) || 0}%</span>
                            </label>
                            <button type="button" class="btn small flag-save">${esc(t("flags.save", "Save"))}</button>
                        </div>
                    </div>
                </div>`;
        }).join("");

        container.querySelectorAll(".feature-flag-row").forEach((row) => {
            const state = row.querySelector(".flag-state");
            const teams = row.querySelector(".flag-teams");
            const percentWrap = row.querySelector(".flag-percent-wrap");
            const percent = row.querySelector(".flag-percent");
            const percentValue = row.querySelector(".flag-percent-value");
            state.addEventListener("change", () => {
                teams.classList.toggle("hidden", state.value !== "teams");
                percentWrap.classList.toggle("hidden", state.value !== "percent");
            });
            percent.addEventListener("input", () => { percentValue.textContent = `${percent.value}%`; });
            row.querySelector(".flag-save").addEventListener("click", async (e) => {
                const button = e.currentTarget;
                try {
                    await Obsidianscout.request(`/api/admin/feature-flags/${encodeURIComponent(row.dataset.key)}`, {
                        method: "PUT",
                        json: { state: state.value, teams: textToTeams(teams.value), percent: parseInt(percent.value, 10) || 0 },
                        button
                    });
                    Obsidianscout.showToast(t("flags.saved", "Flag saved. Other servers pick it up within 30 seconds."), "success");
                    load();
                } catch (err) {
                    Obsidianscout.showToast(err.message || t("flags.save_failed", "Could not save the flag"), "error");
                }
            });
        });
    }

    async function load() {
        const container = document.getElementById("feature-flags-list");
        if (!container) return;
        try {
            const flags = await Obsidianscout.request("/api/admin/feature-flags");
            render(container, Array.isArray(flags) ? flags : []);
        } catch (err) {
            if (err && err.status === 403) {
                document.getElementById("feature-flags-card")?.classList.add("hidden");
                return;
            }
            container.innerHTML = `<p class="notice">${esc(err.message || t("flags.load_failed", "Could not load flags"))}</p>`;
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        // Wait for common.js (a module) to set up window.Obsidianscout.
        const start = () => (window.Obsidianscout && Obsidianscout.request ? load() : setTimeout(start, 100));
        start();
    });
})();
