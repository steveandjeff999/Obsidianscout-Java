
function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}

let currentTeams = [];
let currentUser = null;
let currentEventKey = "";
let currentSettings = null;

let originalTableCardHTML = "";
let tableCard = null;

document.addEventListener("DOMContentLoaded", async () => {
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) {
        return;
    }
    currentUser = me;

    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();

    tableCard = document.getElementById("teams-list");
    originalTableCardHTML = tableCard.innerHTML;

    await initTeamsPage();
    Obsidianscout.liveRefresh(["schedule", "rankings"], () => loadTeams(currentEventKey), { eventKey: () => currentEventKey });
});

async function initTeamsPage() {
    Obsidianscout.showLoadingSpinner(tableCard, "Loading events and teams...");

    try {
        const settingsResponse = await Obsidianscout.request("/api/settings");
        const settings = settingsResponse.settings;
        currentSettings = settings;
        currentEventKey = Obsidianscout.resolveEventKey(settings);

        const isAdmin = Obsidianscout.isAdmin(currentUser.role);
        const isFtc = (window.Obsidianscout && typeof Obsidianscout.getProgram === 'function')
            ? Obsidianscout.getProgram() === "FTC"
            : (settings && settings.program === "FTC");
        const effectiveUseEpa = !isFtc && settings.useStatboticsEpa;
        const effectiveUsexP = !isFtc && (settings.useMatch13xP ?? settings.useMatch13Exp);
        const effectiveUseOpr = settings.useTbaOpr;

        // Restore HTML
        tableCard.innerHTML = originalTableCardHTML;

        // Apply visibility for OPR/EPA/xP headers and modal fields
        const thOpr = document.getElementById("th-team-opr");
        const thEpa = document.getElementById("th-team-epa");
        const thxP = document.getElementById("th-team-xP");
        if (thOpr) {
            thOpr.style.display = effectiveUseOpr ? "" : "none";
            if (isFtc) thOpr.textContent = "FTC OPR";
        }
        if (thEpa) thEpa.style.display = effectiveUseEpa ? "" : "none";
        if (thxP) thxP.style.display = effectiveUsexP ? "" : "none";

        const fieldOpr = document.getElementById("field-team-opr");
        const fieldEpa = document.getElementById("field-team-epa");
        const fieldxP = document.getElementById("field-team-xP");
        if (fieldOpr) fieldOpr.style.display = effectiveUseOpr ? "" : "none";
        if (fieldEpa) fieldEpa.style.display = effectiveUseEpa ? "" : "none";
        if (fieldxP) fieldxP.style.display = effectiveUsexP ? "" : "none";

        // Populate event filter select dropdown
        const eventFilter = document.getElementById("event-filter");
        const events = await Obsidianscout.request(`/api/events?year=${settings.year}&cached=1`);
        eventFilter.innerHTML = "";
        events.forEach(e => {
            const opt = document.createElement("option");
            opt.value = e.eventKey;
            opt.textContent = `${e.name} (${e.eventKey})`;
            if (e.eventKey === currentEventKey) {
                opt.selected = true;
            }
            eventFilter.appendChild(opt);
        });

        eventFilter.addEventListener("change", async () => {
            currentEventKey = eventFilter.value;
            await loadTeams(currentEventKey);
        });

        const syncButton = document.getElementById("sync-event");
        const statsButton = document.getElementById("sync-stats");

        if (!isAdmin) {
            syncButton.disabled = true;
            statsButton.disabled = true;
        } else {
            document.getElementById("add-team-btn").classList.remove("hidden");
            document.querySelectorAll(".admin-only").forEach(h => h.classList.remove("hidden"));

            syncButton.addEventListener("click", async () => {
                await runSync(syncButton, "/api/integrations/sync/event");
                const refreshed = await Obsidianscout.request("/api/settings");
                currentEventKey = Obsidianscout.resolveEventKey(refreshed.settings);
                if (eventFilter) eventFilter.value = currentEventKey;
                await loadTeams(currentEventKey);
            });

            statsButton.addEventListener("click", async () => {
                await runSync(statsButton, "/api/integrations/sync/stats");
                await loadTeams(currentEventKey);
            });

            await setupModal(() => currentEventKey);
        }

        await loadTeams(currentEventKey);

    } catch (error) {
        console.error("Failed to load page data:", error);
        Obsidianscout.showRetryButton(tableCard, "Failed to load page data: " + error.message, initTeamsPage);
    }
}

function renderTeamsTable(teams, eventKey) {
    const table = document.getElementById("teams-table");
    const body = table.querySelector("tbody");
    currentTeams = teams;
    const isAdmin = currentUser && Obsidianscout.isAdmin(currentUser.role);

    body.innerHTML = "";

    if (teams.length === 0) {
        body.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--muted); padding: 24px;">No teams found for this event.</td></tr>';
        return;
    }

    teams.forEach((team) => {
        const row = document.createElement("tr");
        const location = [team.city, team.state, team.country].filter(Boolean).join(", ");
        let actionHtml = "";
        if (isAdmin) {
            actionHtml = `<td class="admin-only" style="display: flex; gap: 8px;">
                <button class="btn-icon-edit" data-action="edit" data-number="${team.teamNumber}">Edit</button>
                <button class="btn-icon-edit delete" data-action="delete" data-number="${team.teamNumber}" data-key="${team.teamKey}" style="color: #c84b31; border-color: rgba(200, 75, 49, 0.25);">Delete</button>
            </td>`;
        }
        const displayNum = Obsidianscout.formatTeam(team.teamKey, team.teamNumber);
        const isFtc = (window.Obsidianscout && typeof Obsidianscout.getProgram === 'function')
            ? Obsidianscout.getProgram() === "FTC"
            : (currentSettings && currentSettings.program === "FTC");
        const effectiveUseEpa = !isFtc && currentSettings && currentSettings.useStatboticsEpa;
        const effectiveUsexP = !isFtc && currentSettings && (currentSettings.useMatch13xP ?? currentSettings.useMatch13Exp);
        const effectiveUseOpr = currentSettings && currentSettings.useTbaOpr;

        const oprCell = effectiveUseOpr ? `<td>${team.opr !== null ? team.opr.toFixed(2) : ""}</td>` : "";
        const epaCell = effectiveUseEpa ? `<td>${team.epa !== null ? team.epa.toFixed(2) : ""}</td>` : "";
        const xPVal = team.xP ?? team.exp;
        const xPCell = effectiveUsexP ? `<td>${xPVal !== null && xPVal !== undefined ? xPVal.toFixed(2) : ""}</td>` : "";
        row.innerHTML = `
            <td><a href="/team?teamNumber=${team.teamNumber}&eventKey=${eventKey}" class="team-profile-link">${displayNum}</a></td>
            <td><a href="/team?teamNumber=${team.teamNumber}&eventKey=${eventKey}" class="team-name-link">${team.nickname || team.name || ""}</a></td>
            <td>${location}</td>
            <td>${team.averagePoints !== null && team.averagePoints !== undefined ? team.averagePoints.toFixed(1) : ""}</td>
            ${oprCell}
            ${epaCell}
            ${xPCell}
            ${actionHtml}
        `;
        body.appendChild(row);
    });
    if (eventKey && window.Obsidianscout && typeof window.Obsidianscout.applyAvatarsToContainer === "function") {
        window.Obsidianscout.applyAvatarsToContainer(body, eventKey, "a.team-profile-link");
    }

    // Wire edit & delete buttons
    if (isAdmin) {
        body.querySelectorAll('[data-action="edit"]').forEach(btn => {
            btn.addEventListener("click", () => {
                const num = parseInt(btn.getAttribute("data-number"));
                const team = currentTeams.find(t => t.teamNumber === num);
                if (team) {
                    openEditModal(team);
                }
            });
        });
        body.querySelectorAll('[data-action="delete"]').forEach(btn => {
            btn.addEventListener("click", async () => {
                const num = btn.getAttribute("data-number");
                const teamKey = btn.getAttribute("data-key");
                if (await window.Obsidianscout.confirmDialog(`Are you sure you want to delete team ${num}?`, { danger: true })) {
                    try {
                        await Obsidianscout.request(`/api/teams?eventKey=${eventKey}&teamKey=${teamKey}`, { method: "DELETE" });
                        Obsidianscout.showToast("Team deleted successfully", "success");
                        await loadTeams(eventKey);
                    } catch (error) {
                        Obsidianscout.showToast(error.message || "Failed to delete team", "error");
                    }
                }
            });
        });
    }
}

async function loadTeams(eventKey) {
    const table = document.getElementById("teams-table");
    const body = table.querySelector("tbody");

    if (!eventKey) {
        Obsidianscout.showToast("Set year and event code in settings", "error");
        body.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--muted);">No event selected</td></tr>';
        return;
    }

    const quiet = Obsidianscout.isQuietRefresh();
    const cacheKey = `/api/teams?eventKey=${eventKey}`;
    const cachedTeams = Obsidianscout.getCachedData ? Obsidianscout.getCachedData(cacheKey) : null;
    let hasRenderedCache = false;

    if (Array.isArray(cachedTeams) && cachedTeams.length > 0) {
        renderTeamsTable(cachedTeams, eventKey);
        hasRenderedCache = true;
    } else if (!quiet) {
        body.innerHTML = '<tr><td colspan="7" style="text-align: center; padding: 24px;"><div class="spinner" style="margin: 0 auto 12px; width: 32px; height: 32px;"></div><div>Loading teams...</div></td></tr>';
    }

    try {
        const teams = await Obsidianscout.request(cacheKey);
        if (Array.isArray(teams)) {
            renderTeamsTable(teams, eventKey);
        } else if (!hasRenderedCache) {
            body.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--muted); padding: 24px;">Failed to load teams.</td></tr>';
        }
    } catch (error) {
        if (quiet) throw error;
        if (!hasRenderedCache) {
            body.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 24px;">
                <div class="retry-error-text" style="margin-bottom: 12px;">Failed to load teams: ${error.message}</div>
                <button class="retry-btn" type="button" id="retry-teams-btn">Retry</button>
            </td></tr>`;
            document.getElementById("retry-teams-btn").addEventListener("click", () => loadTeams(eventKey));
        }
    }
}

async function runSync(button, path) {
    button.disabled = true;
    try {
        const response = await Obsidianscout.request(path, { method: "POST" });
        Obsidianscout.showToast(response.message || "Sync complete", "success");
    } catch (error) {
        Obsidianscout.showToast(error.message || "Sync failed", "error");
    } finally {
        button.disabled = false;
    }
}

async function setupModal(defaultEventKey) {
    const modal = document.getElementById("team-modal");
    const form = document.getElementById("team-form");
    const addBtn = document.getElementById("add-team-btn");
    const closeBtn = document.getElementById("team-modal-close");
    const cancelBtn = document.getElementById("team-modal-cancel");

    const eventSelect = document.getElementById("team-event-key");
    const numberInput = document.getElementById("team-number");
    const nameInput = document.getElementById("team-name");
    const cityInput = document.getElementById("team-city");
    const stateInput = document.getElementById("team-state");
    const countryInput = document.getElementById("team-country");
    const oprInput = document.getElementById("team-opr");
    const epaInput = document.getElementById("team-epa");
    const xPInput = document.getElementById("team-xP");
    const titleEl = document.getElementById("team-modal-title");

    // Populate events dropdown
    try {
        const events = await Obsidianscout.request("/api/events?cached=1");
        eventSelect.innerHTML = "";
        events.forEach(e => {
            const opt = document.createElement("option");
            opt.value = e.eventKey;
            opt.textContent = `${e.name} (${e.eventKey})`;
            eventSelect.appendChild(opt);
        });
    } catch (err) {
        console.error("Failed to load events list", err);
    }

    function openModal() {
        modal.classList.add("show");
    }

    function closeModal() {
        modal.classList.remove("show");
        form.reset();
        numberInput.removeAttribute("disabled");
        eventSelect.removeAttribute("disabled");
        const activeKey = typeof defaultEventKey === "function" ? defaultEventKey() : defaultEventKey;
        eventSelect.value = activeKey || "";
    }

    addBtn.addEventListener("click", () => {
        titleEl.textContent = t('teams.add_team_manually', "Add Team Manually");
        numberInput.removeAttribute("disabled");
        eventSelect.removeAttribute("disabled");
        const activeKey = typeof defaultEventKey === "function" ? defaultEventKey() : defaultEventKey;
        eventSelect.value = activeKey || "";
        openModal();
    });

    closeBtn.addEventListener("click", closeModal);
    cancelBtn.addEventListener("click", closeModal);

    modal.addEventListener("click", (e) => {
        if (e.target === modal) {
            closeModal();
        }
    });

    form.addEventListener("submit", async (e) => {
        e.preventDefault();

        const submitBtn = form.querySelector('button[type="submit"]');
        const teamName = nameInput.value.trim() || null;

        const payload = {
            eventKey: eventSelect.value,
            teamKey: `${Obsidianscout.getProgramPrefix()}${numberInput.value.trim()}`,
            teamNumber: parseInt(numberInput.value.trim()),
            nickname: teamName,
            name: teamName,
            city: cityInput.value.trim() || null,
            state: stateInput.value.trim() || null,
            country: countryInput.value.trim() || null,
            opr: oprInput && oprInput.value ? parseFloat(oprInput.value) : null,
            epa: epaInput && epaInput.value ? parseFloat(epaInput.value) : null,
            xP: xPInput && xPInput.value ? parseFloat(xPInput.value) : null
        };

        try {
            await Obsidianscout.request("/api/teams", {
                method: "POST",
                json: payload,
                button: submitBtn
            });
            Obsidianscout.showToast("Team saved successfully", "success");
            closeModal();
            const activeEvent = eventSelect.value;
            currentEventKey = activeEvent;
            const eventFilter = document.getElementById("event-filter");
            if (eventFilter) {
                eventFilter.value = activeEvent;
            }
            await loadTeams(activeEvent);
        } catch (error) {
            Obsidianscout.showToast(error.message || "Failed to save team", "error");
        } finally {
            Obsidianscout.setButtonLoading(submitBtn, false);
        }
    });
}

function openEditModal(team) {
    const modal = document.getElementById("team-modal");
    const eventSelect = document.getElementById("team-event-key");
    const numberInput = document.getElementById("team-number");
    const nameInput = document.getElementById("team-name");
    const cityInput = document.getElementById("team-city");
    const stateInput = document.getElementById("team-state");
    const countryInput = document.getElementById("team-country");
    const oprInput = document.getElementById("team-opr");
    const epaInput = document.getElementById("team-epa");
    const xPInput = document.getElementById("team-xP");
    const titleEl = document.getElementById("team-modal-title");

    titleEl.textContent = t('teams.edit_team', "Edit Team");
    eventSelect.value = team.eventKey;
    eventSelect.setAttribute("disabled", "true");

    numberInput.value = team.teamNumber;
    numberInput.setAttribute("disabled", "true");

    nameInput.value = team.nickname || team.name || "";
    cityInput.value = team.city || "";
    stateInput.value = team.state || "";
    countryInput.value = team.country || "USA";
    if (oprInput) oprInput.value = team.opr !== null ? team.opr : "";
    if (epaInput) epaInput.value = team.epa !== null ? team.epa : "";
    if (xPInput) xPInput.value = (team.xP ?? team.exp) !== null && (team.xP ?? team.exp) !== undefined ? (team.xP ?? team.exp) : "";

    modal.classList.add("show");
}
