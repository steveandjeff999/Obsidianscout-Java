
function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}

document.addEventListener("DOMContentLoaded", async () => {
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) {
        return;
    }

    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();

    const state = {
        currentUser: me,
        settings: null,
        config: null,
        fields: [],
        events: [],
        teams: [],
        entries: [],
        eventKey: "",
        selectedTeamNumber: null,
        quickFieldId: ""
    };

    // Setup wrapper for dynamic content
    const mainContent = document.querySelector(".main-content");
    const titleCard = mainContent.querySelector(".card");
    const dynamicContainer = document.createElement("div");
    dynamicContainer.id = "pit-dynamic-container";
    
    let nextSib = titleCard.nextElementSibling;
    while (nextSib) {
        const temp = nextSib.nextElementSibling;
        dynamicContainer.appendChild(nextSib);
        nextSib = temp;
    }
    mainContent.appendChild(dynamicContainer);
    const originalHTML = dynamicContainer.innerHTML;

    async function loadAllPitData() {
        state.reload = loadAllPitData;
        Obsidianscout.showLoadingSpinner(dynamicContainer, "Loading pit scouting data...");
        try {
            const settingsResponse = await Obsidianscout.request("/api/settings");
            state.settings = settingsResponse.settings;
            state.eventKey = Obsidianscout.resolveEventKey(state.settings);

            const [config, entries, events] = await Promise.all([
                Obsidianscout.request("/api/pit-config"),
                Obsidianscout.request("/api/pit-scouting?includePrescout=true&all=true"),
                Obsidianscout.request(`/api/events?year=${state.settings.year}&cached=1`)
            ]);

            dynamicContainer.innerHTML = originalHTML;

            state.config = config || {};
            state.fields = buildDisplayFields((state.config && state.config.fields) || []);
            state.entries = normalizeEntries(entries);
            state.events = normalizeEvents(events, state.eventKey, state.settings);
            state.quickFieldId = pickDefaultQuickField(state.fields);

            initControls(state);
            await loadTeamsForEvent(state);
            renderAll(state);
        } catch (error) {
            console.error("Failed to load pit data:", error);
            Obsidianscout.showRetryButton(dynamicContainer, "Failed to load pit scouting data: " + error.message, loadAllPitData);
        }
    }

    await loadAllPitData();

    Obsidianscout.liveRefresh(["pit-scouting"], async () => {
        if (!state.config) return;
        state.entries = normalizeEntries(await Obsidianscout.request("/api/pit-scouting?includePrescout=true&all=true"));
        renderAll(state);
    });
});

function normalizeEntries(entries) {
    return (Array.isArray(entries) ? entries : []).map(e => {
        if (e.isPrescout) {
            return { ...e, eventKey: "prescout", rawEventKey: e.eventKey };
        }
        return e;
    });
}

const RESERVED_FIELDS = new Set(["eventKey", "targetTeamNumber"]);

function initControls(state) {
    const eventFilter = document.getElementById("event-filter");
    const teamSearch = document.getElementById("team-search");
    const fieldFilter = document.getElementById("field-filter");
    const missingOnly = document.getElementById("missing-only");
    const exportButton = document.getElementById("export-pit-csv");

    eventFilter.innerHTML = "";
    state.events.forEach((event) => {
        const option = document.createElement("option");
        option.value = event.eventKey;
        option.textContent = event.eventKey ? `${event.name} (${event.eventKey})` : event.name;
        option.selected = event.eventKey === state.eventKey;
        eventFilter.appendChild(option);
    });
    eventFilter.addEventListener("change", async () => {
        state.eventKey = eventFilter.value;
        state.selectedTeamNumber = null;
        await loadTeamsForEvent(state);
        renderAll(state);
    });

    fieldFilter.innerHTML = "";
    state.fields.forEach((field) => {
        const option = document.createElement("option");
        option.value = field.id;
        option.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label;
        option.selected = field.id === state.quickFieldId;
        fieldFilter.appendChild(option);
    });
    fieldFilter.addEventListener("change", () => {
        state.quickFieldId = fieldFilter.value;
        renderTable(state);
    });

    teamSearch.addEventListener("input", () => renderTable(state));
    missingOnly.addEventListener("change", () => renderTable(state));
    exportButton.addEventListener("click", () => exportCsv(state));
    const powerBiButton = document.getElementById("export-pit-powerbi");
    if (powerBiButton) {
        powerBiButton.addEventListener("click", () => exportPowerBi(state));
    }
}

async function loadTeamsForEvent(state) {
    if (!state.eventKey) {
        state.teams = [];
        return;
    }
    if (state.eventKey === "prescout") {
        const uniqueTeams = Array.from(new Set(state.entries.filter(e => e.isPrescout).map(e => e.targetTeamNumber).filter(Boolean)));
        state.teams = uniqueTeams.map(teamNumber => ({ teamNumber, teamKey: `${Obsidianscout.getProgramPrefix()}${teamNumber}`, nickname: `Team ${teamNumber}` }));
        return;
    }
    try {
        const teams = await Obsidianscout.request(`/api/teams?eventKey=${state.eventKey}`);
        state.teams = Array.isArray(teams) ? teams : [];
    } catch (error) {
        state.teams = [];
    }
}

function renderAll(state) {
    renderMetrics(state);
    renderTable(state);
    renderDetail(state);
}

function renderMetrics(state) {
    const entries = entriesForEvent(state);
    const latestByTeam = latestEntriesByTeam(entries);
    const totalTeams = buildRows(state, latestByTeam).length;
    const scoutedTeams = latestByTeam.size;
    const lastUpdated = entries
        .map((entry) => new Date(entry.createdAt))
        .filter((date) => !Number.isNaN(date.getTime()))
        .sort((a, b) => b - a)[0];

    document.getElementById("pit-entry-count").textContent = entries.length.toString();
    document.getElementById("pit-team-count").textContent = scoutedTeams.toString();
    document.getElementById("pit-coverage").textContent = totalTeams ? `${Math.round((scoutedTeams / totalTeams) * 100)}%` : "0%";
    document.getElementById("pit-last-updated").textContent = lastUpdated ? lastUpdated.toLocaleDateString() : "--";
}

function renderTable(state) {
    const table = document.getElementById("pit-data-table");
    const body = table.querySelector("tbody");
    const rows = filteredRows(state);
    const quickField = fieldById(state, state.quickFieldId);
    const header = document.getElementById("quick-field-header");
    const countBadge = document.getElementById("pit-table-count");
    const status = document.getElementById("pit-filter-status");

    header.textContent = quickField ? ((window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(quickField.label) : quickField.label) : ((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('quick_field','Quick Field') : 'Quick Field');
    countBadge.textContent = `${rows.length} ${(window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(rows.length === 1 ? 'team' : 'teams', rows.length === 1 ? 'team' : 'teams') : (rows.length === 1 ? 'team' : 'teams')}`;
    status.textContent = summarizeFilters(state, rows.length);
    body.innerHTML = "";

    const showEvent = !state.eventKey;
    const thEvent = document.getElementById("th-pit-data-event");
    if (thEvent) thEvent.style.display = showEvent ? "" : "none";

    if (!rows.length) {
        const row = document.createElement("tr");
        const cell = document.createElement("td");
        cell.colSpan = showEvent ? 5 : 4;
        cell.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.no_teams_match','No teams match the current filters.') : 'No teams match the current filters.';
        row.appendChild(cell);
        body.appendChild(row);
        return;
    }

    rows.forEach((rowData) => {
        const row = document.createElement("tr");
        row.className = "clickable-row";
        if (rowData.teamNumber === state.selectedTeamNumber) {
            row.classList.add("selected");
        }

        const tdTeam = document.createElement("td");
        tdTeam.textContent = teamLabel(rowData);
        if (rowData.entry && rowData.entry.hasDiscrepancy) {
            const warnSpan = document.createElement("span");
            warnSpan.className = "material-symbols-outlined";
            warnSpan.textContent = "warning";
            warnSpan.style.fontSize = "1em";
            warnSpan.style.marginLeft = "4px";
            warnSpan.style.color = "#eab308";
            warnSpan.style.fontWeight = "bold";
            warnSpan.title = "Discrepancy detected between partner teams: " + (rowData.entry.conflictingTeams || []).join(", ");
            tdTeam.appendChild(warnSpan);
        }
        row.appendChild(tdTeam);

        if (showEvent) {
            const eventLabel = rowData.entry
                ? (rowData.entry.isPrescout
                    ? (rowData.entry.rawEventKey ? `Prescout (${rowData.entry.rawEventKey})` : "Prescout")
                    : (rowData.entry.eventKey || "--"))
                : "--";
            appendCell(row, eventLabel);
        }

        appendStatusCell(row, (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? (rowData.entry ? Obsidianscout.t('scouted','Scouted') : Obsidianscout.t('missing','Missing')) : (rowData.entry ? 'Scouted' : 'Missing'), Boolean(rowData.entry));
        appendCell(row, rowData.entry ? formatDateTime(rowData.entry.createdAt) : "--");
        appendCell(row, rowData.entry && quickField ? formatValue(quickField, rowData.entry.data[quickField.id]) : "--");

        row.addEventListener("click", () => {
            state.selectedTeamNumber = rowData.teamNumber;
            renderTable(state);
            renderDetail(state);
        });
        body.appendChild(row);
    });
}

function renderDetail(state) {
    const detail = document.getElementById("pit-detail");
    const title = document.getElementById("pit-detail-title");
    const status = document.getElementById("pit-detail-status");
    const latestByTeam = latestEntriesByTeam(entriesForEvent(state));
    const rows = buildRows(state, latestByTeam);
    const selected = rows.find((row) => row.teamNumber === state.selectedTeamNumber);

    detail.innerHTML = "";
    if (!selected) {
        title.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.select_team','Select a team') : 'Select a team';
        status.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.no_team_selected',t('pit_data.no_team_selected', 'No team selected')) : t('pit_data.no_team_selected', 'No team selected');
        const notice = document.createElement("p");
        notice.className = "notice";
        notice.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.choose_team_notice','Choose a team from the coverage table to see its pit scouting answers.') : 'Choose a team from the coverage table to see its pit scouting answers.';
        detail.appendChild(notice);
        return;
    }

    title.textContent = teamLabel(selected);
    status.textContent = selected.entry ? `${(window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.updated','Updated') : 'Updated'} ${formatDateTime(selected.entry.createdAt)}` : ((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.needs_pit','Needs pit scouting') : 'Needs pit scouting');

    const canManagePit = state.currentUser && (Obsidianscout.isAdmin(state.currentUser.role) || Obsidianscout.isSuperAdmin(state.currentUser.role));
    if (canManagePit && selected.entry) {
        const actionRow = document.createElement("div");
        actionRow.className = "row gap-8 mb-16 wrap align-center";
        actionRow.style.cssText = "padding-bottom: 12px; border-bottom: 1px solid var(--border-color, #27272a);";
        actionRow.innerHTML = `
            <button id="btn-edit-pit-entry" class="btn secondary btn-sm" style="display:inline-flex; align-items:center; gap:6px; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:16px;">edit</span> Edit Entry
            </button>
            <button id="btn-delete-pit-entry" class="btn danger btn-sm" style="display:inline-flex; align-items:center; gap:6px; cursor:pointer; background:rgba(239, 68, 68, 0.15); color:#f87171; border:1px solid rgba(239, 68, 68, 0.3);">
                <span class="material-symbols-outlined" style="font-size:16px;">delete</span> Delete Entry
            </button>
        `;
        actionRow.querySelector("#btn-edit-pit-entry").addEventListener("click", () => {
            Obsidianscout.openEditEntryModal({
                type: "pit",
                fields: state.config ? state.config.fields || [] : [],
                entry: selected.entry,
                onSaved: async () => {
                    if (typeof state.reload === 'function') await state.reload();
                }
            });
        });
        actionRow.querySelector("#btn-delete-pit-entry").addEventListener("click", () => {
            Obsidianscout.confirmAndDeleteEntry(selected.entry, "pit", async () => {
                if (typeof state.reload === 'function') await state.reload();
            });
        });
        detail.appendChild(actionRow);
    }

    if (selected.entry && selected.entry.hasDiscrepancy) {
        const warnBanner = document.createElement("div");
        warnBanner.className = "sharing-notice mb-12";
        warnBanner.style.borderColor = "#eab308";
        warnBanner.style.background = "rgba(234, 179, 8, 0.08)";
        warnBanner.style.color = "#854d0e";
        warnBanner.style.padding = "12px 16px";
        warnBanner.style.borderRadius = "var(--radius)";
        warnBanner.style.border = "1px solid #eab308";
        warnBanner.innerHTML = `
            <div style="display:flex; align-items:flex-start; gap:10px;">
                <span class="icon" style="font-size:1.2rem;"><span class="material-symbols-outlined">warning</span></span>
                <div style="flex:1;">
                    <div style="font-weight:700; color:#fbbf24;">Discrepancy Detected</div>
                    <div style="font-size:0.85rem; margin-top:2px; color:var(--ink);">
                        Different pit scouting data exists for this team from partner teams: <strong>${(selected.entry.conflictingTeams || []).join(", ")}</strong>.
                    </div>
                    ${canManagePit ? `<button id="btn-resolve-conflict" class="btn primary btn-sm" style="margin-top:8px; background:#eab308; color:#0f172a; font-weight:700; border:none; padding:5px 12px; border-radius:var(--radius-sm); cursor:pointer; font-size:0.8rem;">
                        <span class="material-symbols-outlined">bolt</span> Resolve Discrepancy
                    </button>` : ""}
                </div>
            </div>
        `;
        const resolveBtn = warnBanner.querySelector("#btn-resolve-conflict");
        if (resolveBtn) {
            resolveBtn.addEventListener("click", () => {
                const conflicting = (state.entries || []).filter(e =>
                    e.targetTeamNumber === selected.teamNumber &&
                    (e.eventKey === state.eventKey || (e.isPrescout && state.eventKey === 'prescout'))
                );
                Obsidianscout.openConflictResolutionModal({
                    type: "pit",
                    fields: state.config ? state.config.fields || [] : [],
                    conflictingEntries: conflicting.length > 0 ? conflicting : [selected.entry],
                    onResolved: () => {
                        if (typeof state.reload === 'function') state.reload();
                    }
                });
            });
        }
        detail.appendChild(warnBanner);
    }

    if (!selected.entry) {
        const notice = document.createElement("p");
        notice.className = "notice";
        notice.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.no_pit_entry','No pit entry has been submitted for this team at the selected event.') : 'No pit entry has been submitted for this team at the selected event.';
        detail.appendChild(notice);
        return;
    }

    const metaGroup = document.createElement("div");
    metaGroup.className = "pit-detail-group";
    const eventItem = document.createElement("div");
    eventItem.className = "pit-detail-item";
    const eventLabel = document.createElement("span");
    eventLabel.className = "pit-detail-label";
    eventLabel.textContent = "Event";
    const eventVal = document.createElement("span");
    eventVal.className = "pit-detail-value";
    eventVal.textContent = selected.entry.isPrescout
        ? (selected.entry.rawEventKey ? `Prescout (${selected.entry.rawEventKey})` : "Prescout")
        : (selected.entry.eventKey || "--");
    eventItem.appendChild(eventLabel);
    eventItem.appendChild(eventVal);
    metaGroup.appendChild(eventItem);
    detail.appendChild(metaGroup);

    const groups = groupFields(state.config.fields || []);
    groups.forEach((group) => {
        const groupNode = document.createElement("div");
        groupNode.className = "pit-detail-group";

        if (group.title) {
            const groupTitle = document.createElement("h3");
            groupTitle.textContent = group.title;
            groupNode.appendChild(groupTitle);
        }

        group.fields.forEach((field) => {
            const item = document.createElement("div");
            item.className = "pit-detail-item";
            const val = selected.entry.data[field.id];
            const isImage = (field.type === "image" || field.type === "image_upload" || field.type === "photo" || (typeof val === "string" && (val.startsWith("data:image/") || val.startsWith("/api/blobs/"))));

            const label = document.createElement("span");
            label.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label;
            item.appendChild(label);

            if (isImage && val) {
                const imageCard = document.createElement("div");
                imageCard.className = "pit-detail-image-card";
                imageCard.style.cssText = "margin-top:6px;padding:8px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.1);border-radius:var(--radius);display:flex;flex-direction:column;align-items:center;gap:6px;";
                const imgEl = document.createElement("img");
                imgEl.src = val;
                imgEl.style.cssText = "max-width:100%;max-height:200px;object-fit:contain;border-radius:var(--radius);cursor:pointer;";
                imgEl.title = "Click to inspect full image";
                imgEl.addEventListener("click", () => {
                    Obsidianscout.showImageModal(val, `${(window.Obsidianscout && typeof Obsidianscout.localize === 'function' ? Obsidianscout.localize(field.label) : field.label)} - Team ${selected.teamNumber}`);
                });
                const hint = document.createElement("span");
                hint.style.cssText = "font-size:0.75rem;color:#38bdf8;cursor:pointer;";
                hint.innerHTML = '<span class="material-symbols-outlined">search</span> Tap image to zoom';
                hint.addEventListener("click", () => {
                    Obsidianscout.showImageModal(val, `${(window.Obsidianscout && typeof Obsidianscout.localize === 'function' ? Obsidianscout.localize(field.label) : field.label)} - Team ${selected.teamNumber}`);
                });
                imageCard.appendChild(imgEl);
                imageCard.appendChild(hint);
                item.appendChild(imageCard);
            } else {
                const value = document.createElement("strong");
                value.textContent = formatValue(field, val);
                item.appendChild(value);
            }
            groupNode.appendChild(item);
        });

        if (group.fields.length) {
            detail.appendChild(groupNode);
        }
    });
}

function filteredRows(state) {
    const latestByTeam = latestEntriesByTeam(entriesForEvent(state));
    const query = document.getElementById("team-search").value.trim().toLowerCase();
    const missingOnly = document.getElementById("missing-only").checked;
    return buildRows(state, latestByTeam)
        .filter((row) => !missingOnly || !row.entry)
        .filter((row) => {
            if (!query) {
                return true;
            }
            return [
                row.teamNumber,
                row.team?.nickname,
                row.team?.name,
                row.team?.city,
                row.team?.state
            ].filter(Boolean).join(" ").toLowerCase().includes(query);
        });
}

function buildRows(state, latestByTeam) {
    const rows = [];
    const seen = new Set();
    state.teams.forEach((team) => {
        seen.add(team.teamNumber);
        rows.push({
            team,
            teamNumber: team.teamNumber,
            entry: latestByTeam.get(team.teamNumber) || null
        });
    });

    latestByTeam.forEach((entry, teamNumber) => {
        if (!seen.has(teamNumber)) {
            rows.push({
                team: null,
                teamNumber,
                entry
            });
        }
    });

    return rows.sort((a, b) => a.teamNumber - b.teamNumber);
}

function latestEntriesByTeam(entries) {
    const map = new Map();
    entries
        .slice()
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .forEach((entry) => {
            if (entry.targetTeamNumber && !map.has(entry.targetTeamNumber)) {
                map.set(entry.targetTeamNumber, entry);
            }
        });
    return map;
}

function entriesForEvent(state) {
    return state.entries.filter((entry) => !state.eventKey || entry.eventKey === state.eventKey);
}

function buildDisplayFields(fields) {
    return fields.filter((field) =>
        field.type !== "section" && !RESERVED_FIELDS.has(field.id)
    );
}

function groupFields(fields) {
    const groups = [];
    let current = { title: "", fields: [] };
    fields.forEach((field) => {
        if (field.type === "section") {
            return;
        }
        if (!RESERVED_FIELDS.has(field.id)) {
            current.fields.push(field);
        }
    });
    if (current.fields.length) {
        groups.push(current);
    }
    return groups;
}

function pickDefaultQuickField(fields) {
    const preferred = fields.find((field) => ["select", "number", "counter", "rating", "checkbox"].includes(field.type));
    return (preferred || fields[0] || {}).id || "";
}

function fieldById(state, id) {
    return state.fields.find((field) => field.id === id);
}

function normalizeEvents(events, activeKey, settings) {
    const list = [{ eventKey: "", name: "All events", year: settings.year }, { eventKey: "prescout", name: "Prescouting Data", year: settings.year }]
        .concat(Array.isArray(events) ? events.slice() : []);
    if (activeKey && !list.some((event) => event.eventKey === activeKey)) {
        list.splice(1, 0, {
            eventKey: activeKey,
            name: `Configured Event: ${activeKey}`,
            year: settings.year
        });
    }
    return list;
}

function teamLabel(row) {
    const displayNum = row.team ? Obsidianscout.formatTeam(row.team.teamKey, row.teamNumber) : row.teamNumber;
    const name = row.team?.nickname || row.team?.name || "";
    return `${displayNum}${name ? ` ${name}` : ""}`;
}

function appendCell(row, text) {
    const cell = document.createElement("td");
    cell.textContent = text;
    row.appendChild(cell);
}

function appendStatusCell(row, text, complete) {
    const cell = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = complete ? "status-badge complete" : "status-badge missing";
    badge.textContent = text;
    cell.appendChild(badge);
    row.appendChild(cell);
}

function formatValue(field, value) {
    if (value === null || value === undefined || value === "") {
        return "--";
    }
    if (field.type === "image" || field.type === "image_upload" || field.type === "photo" || (typeof value === "string" && (value.startsWith("data:image/") || value.startsWith("/api/blobs/")))) {
        return "📷 [Photo]";
    }
    if (field.type === "checkbox") {
        return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? (value ? Obsidianscout.t('yes','Yes') : Obsidianscout.t('no','No')) : (value ? 'Yes' : 'No');
    }
    if (field.type === "select") {
        const option = (field.options || []).find((item) => item.value === value || item.label === value);
        return option ? ((window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(option.label) : option.label) : String(value);
    }
    return String(value);
}

function formatDateTime(value) {
    if (!value) {
        return "--";
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        return "--";
    }
    return date.toLocaleString();
}

function summarizeFilters(state, count) {
    const pieces = [`${count} visible`];
    if (document.getElementById("missing-only").checked) {
        pieces.push("missing only");
    }
    const query = document.getElementById("team-search").value.trim();
    if (query) {
        pieces.push(`search: ${query}`);
    }
    return pieces.join(" | ");
}

function exportCsv(state) {
    const rows = filteredRows(state);
    const header = [
        (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.csv.team_number','Team Number') : 'Team Number',
        (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.csv.team_name','Team Name') : 'Team Name',
        (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.csv.status','Status') : 'Status',
        (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('pitdata.csv.updated','Updated') : 'Updated'
    ].concat(state.fields.map((field) => (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label));
    const csvRows = [header];

    rows.forEach((row) => {
        const entry = row.entry;
        csvRows.push([
            row.teamNumber,
            row.team?.nickname || row.team?.name || "",
            entry ? ((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('scouted','Scouted') : 'Scouted') : ((window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('missing','Missing') : 'Missing'),
            entry ? formatDateTime(entry.createdAt) : ""
        ].concat(state.fields.map((field) => entry ? formatValue(field, entry.data[field.id]) : "")));
    });

    const csvText = csvRows.map((row) => row.map(csvCell).join(",")).join("\r\n");
    const blob = new Blob([csvText], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `pit-data-${state.eventKey || "all"}.csv`;
    link.click();
    URL.revokeObjectURL(url);
}

/**
 * Power BI export of the visible pit table: one row per team (latest pit entry),
 * including teams not scouted yet so coverage can be measured.
 */
function exportPowerBi(state) {
    const PBI = window.ObsidianscoutPowerBI;
    if (!PBI) return;
    const rows = filteredRows(state);
    const fields = state.fields;

    const columns = [
        { name: "Team Number", type: "number" },
        { name: "Team Key", type: "text" },
        { name: "Team Name", type: "text" },
        { name: "City", type: "text" },
        { name: "State/Province", type: "text" },
        { name: "Country", type: "text" },
        { name: "Scouted", type: "boolean" },
        { name: "Entry ID", type: "text" },
        { name: "Event Key", type: "text" },
        { name: "Prescout", type: "boolean" },
        { name: "Scouted By", type: "text" },
        { name: "Scouting Team", type: "number" },
        { name: "Updated At", type: "datetime" }
    ].concat(fields.map((field) => ({ name: PBI.localize(field.label || field.id), type: PBI.fieldColumnType(field) })));

    const tableRows = rows.map((row) => {
        const team = row.team || {};
        const entry = row.entry;
        return [
            row.teamNumber,
            team.teamKey || "",
            team.nickname || team.name || "",
            team.city || "",
            team.state || team.stateProv || "",
            team.country || "",
            !!entry,
            entry ? entry.id : null,
            entry ? (entry.isPrescout ? entry.rawEventKey : entry.eventKey) : null,
            entry ? !!entry.isPrescout : null,
            entry ? Obsidianscout.formatScouter(entry) : null,
            entry ? entry.ownerTeamNumber : null,
            entry ? entry.createdAt : null
        ].concat(fields.map((field) => entry && entry.data ? PBI.fieldValue(field, entry.data[field.id]) : null));
    });

    PBI.download(`pit-data-${state.eventKey || "all"}`, columns, tableRows, "PitData");
}

function csvCell(value) {
    let text = value === null || value === undefined ? "" : String(value);
    // Spreadsheets run cells starting with = + - @ as formulas; show them as text instead.
    if (/^[=+\-@\t\r]/.test(text) && !/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(text)) text = "'" + text;
    return `"${text.replace(/"/g, '""')}"`;
}
