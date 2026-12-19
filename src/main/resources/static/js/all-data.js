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
        eventKey: "",
        events: [],
        teamsByNumber: new Map(),
        configs: {
            match: null,
            pit: null,
            qualitative: null
        },
        entries: [], // Combined normalized entries
        selectedEntryId: null,
        filters: {
            eventKey: "",
            teamQuery: "",
            type: "all",
            matchNumber: "",
            sortBy: "match-type"
        },
        reload: null
    };

    // Setup wrapper for dynamic content
    const mainContent = document.querySelector(".main-content");
    const titleCard = mainContent.querySelector(".card");
    const dynamicContainer = document.createElement("div");
    dynamicContainer.id = "all-dynamic-container";
    
    let nextSib = titleCard.nextElementSibling;
    while (nextSib) {
        const temp = nextSib.nextElementSibling;
        dynamicContainer.appendChild(nextSib);
        nextSib = temp;
    }
    mainContent.appendChild(dynamicContainer);
    const originalHTML = dynamicContainer.innerHTML;

    async function loadAllScoutingData() {
        state.reload = loadAllScoutingData;
        Obsidianscout.showLoadingSpinner(dynamicContainer, t('all_data.loading_all_scouting_data', "Loading all scouting data..."));
        try {
            const settingsResponse = await Obsidianscout.request("/api/settings");
            state.settings = settingsResponse ? (settingsResponse.settings || settingsResponse) : {};
            state.eventKey = Obsidianscout.resolveEventKey(state.settings);
            state.filters.eventKey = state.eventKey;

            const [matchConfig, pitConfig, qualConfig, matchEntries, pitEntries, qualEntries, events] = await Promise.all([
                Obsidianscout.request("/api/config"),
                Obsidianscout.request("/api/pit-config"),
                Obsidianscout.request("/api/qual-config"),
                Obsidianscout.request("/api/scouting?includePrescout=true&all=true"),
                Obsidianscout.request("/api/pit-scouting?includePrescout=true&all=true"),
                Obsidianscout.request("/api/qual-scouting?includePrescout=true&all=true"),
                Obsidianscout.request(`/api/events?year=${state.settings.year}&cached=1`)
            ]);

            dynamicContainer.innerHTML = originalHTML;

            state.configs.match = matchConfig;
            state.configs.pit = pitConfig;
            state.configs.qualitative = qualConfig;

            state.events = normalizeEvents(events, state.eventKey, state.settings);
            
            // Normalize and merge entries
            state.entries = mergeEntries(matchEntries || [], pitEntries || [], qualEntries || []);

            // Parse URL parameters for direct deep-linking and search
            const urlParams = new URLSearchParams(window.location.search);
            const paramSearch = urlParams.get("search") || urlParams.get("team") || urlParams.get("teamNumber") || "";
            const paramMatch = urlParams.get("match") || urlParams.get("matchNumber") || "";
            const paramMatchKey = urlParams.get("matchKey") || "";
            const paramEvent = urlParams.get("eventKey") || urlParams.get("event");
            const paramType = urlParams.get("type") || "";
            const paramEntryId = urlParams.get("entryId") || urlParams.get("id") || "";

            if (paramEvent !== null && paramEvent !== undefined) {
                state.filters.eventKey = (paramEvent === "all") ? "" : paramEvent;
            }
            if (paramSearch) {
                state.filters.teamQuery = paramSearch.trim().toLowerCase();
            }
            if (paramMatch) {
                state.filters.matchNumber = paramMatch.trim();
            } else if (paramMatchKey) {
                const matchNum = paramMatchKey.match(/_qm(\d+)/i) || paramMatchKey.match(/(\d+)$/);
                if (matchNum) {
                    state.filters.matchNumber = matchNum[1];
                }
            }
            if (paramType) {
                state.filters.type = paramType.toLowerCase();
            }
            if (paramEntryId) {
                state.selectedEntryId = paramEntryId;
            }

            initControls(state);
            await loadTeamsForEvent(state);
            renderAll(state);
        } catch (error) {
            console.error("Initialization error:", error);
            Obsidianscout.showRetryButton(dynamicContainer, "Failed to load scouting data: " + error.message, loadAllScoutingData);
        }
    }

    await loadAllScoutingData();

    Obsidianscout.liveRefresh(["scouting", "pit-scouting", "qual-scouting"], async () => {
        if (!state.configs.match) return;
        const [matchEntries, pitEntries, qualEntries] = await Promise.all([
            Obsidianscout.request("/api/scouting?includePrescout=true&all=true"),
            Obsidianscout.request("/api/pit-scouting?includePrescout=true&all=true"),
            Obsidianscout.request("/api/qual-scouting?includePrescout=true&all=true")
        ]);
        state.entries = mergeEntries(matchEntries || [], pitEntries || [], qualEntries || []);
        renderAll(state);
    }, { eventKey: () => state.filters.eventKey });
});

const RESERVED_FIELDS = new Set(["eventKey", "matchKey", "matchNumber", "targetTeamNumber"]);

function mergeEntries(match, pit, qual) {
    const list = [];
    
    match.forEach(e => {
        list.push({
            id: `match-${e.id}`,
            originalId: e.id,
            type: "Match",
            ownerTeamNumber: e.ownerTeamNumber,
            targetTeamNumber: e.targetTeamNumber,
            eventKey: e.isPrescout ? "prescout" : e.eventKey,
            rawEventKey: e.eventKey,
            isPrescout: e.isPrescout || false,
            matchNumber: e.matchNumber,
            matchKey: e.matchKey,
            username: e.username || e.scoutName || "Scout",
            scoutName: e.username || e.scoutName || "Scout",
            createdAt: e.createdAt,
            matchPlayedTime: e.matchPlayedTime || null,
            data: e.data,
            hasDiscrepancy: e.hasDiscrepancy || false,
            conflictingTeams: e.conflictingTeams || []
        });
    });

    pit.forEach(e => {
        list.push({
            id: `pit-${e.id}`,
            originalId: e.id,
            type: "Pit",
            ownerTeamNumber: e.ownerTeamNumber,
            targetTeamNumber: e.targetTeamNumber,
            eventKey: e.isPrescout ? "prescout" : e.eventKey,
            rawEventKey: e.eventKey,
            isPrescout: e.isPrescout || false,
            matchNumber: null,
            matchKey: null,
            username: e.username || e.scoutName || "Scout",
            scoutName: e.username || e.scoutName || "Scout",
            createdAt: e.createdAt,
            matchPlayedTime: null,
            data: e.data,
            hasDiscrepancy: e.hasDiscrepancy || false,
            conflictingTeams: e.conflictingTeams || []
        });
    });

    qual.forEach(e => {
        list.push({
            id: `qualitative-${e.id}`,
            originalId: e.id,
            type: "Qualitative",
            ownerTeamNumber: e.ownerTeamNumber,
            targetTeamNumber: e.targetTeamNumber,
            eventKey: e.isPrescout ? "prescout" : e.eventKey,
            rawEventKey: e.eventKey,
            isPrescout: e.isPrescout || false,
            matchNumber: e.matchNumber,
            matchKey: e.matchKey,
            username: e.username || e.scoutName || "Scout",
            scoutName: e.username || e.scoutName || "Scout",
            createdAt: e.createdAt,
            matchPlayedTime: e.matchPlayedTime || null,
            data: e.data,
            hasDiscrepancy: e.hasDiscrepancy || false,
            conflictingTeams: e.conflictingTeams || []
        });
    });

    return list;
}

function normalizeEvents(events, activeKey, settings) {
    const list = [{ eventKey: "", name: "All Events", year: settings.year }, { eventKey: "prescout", name: "Prescouting Data", year: settings.year }]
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

async function loadTeamsForEvent(state) {
    if (!state.filters.eventKey) {
        state.teamsByNumber.clear();
        return;
    }
    if (state.filters.eventKey === "prescout") {
        state.teamsByNumber.clear();
        const uniqueTeams = Array.from(new Set(state.entries.filter(e => e.isPrescout).map(e => e.targetTeamNumber).filter(Boolean)));
        uniqueTeams.forEach(teamNumber => {
            state.teamsByNumber.set(teamNumber, { teamNumber, nickname: `Team ${teamNumber}` });
        });
        return;
    }
    try {
        const teams = await Obsidianscout.request(`/api/teams?eventKey=${state.filters.eventKey}`);
        state.teamsByNumber.clear();
        if (Array.isArray(teams)) {
            teams.forEach(team => {
                state.teamsByNumber.set(team.teamNumber, team);
            });
        }
    } catch (error) {
        state.teamsByNumber.clear();
    }
}

function initControls(state) {
    const eventFilter = document.getElementById("event-filter");
    const teamSearch = document.getElementById("team-search");
    const typeFilter = document.getElementById("type-filter");
    const matchFilter = document.getElementById("match-filter");
    const sortSelect = document.getElementById("sort-select");
    const resetButton = document.getElementById("reset-filters");
    const exportButton = document.getElementById("export-csv");

    eventFilter.innerHTML = "";
    state.events.forEach((event) => {
        const option = document.createElement("option");
        option.value = event.eventKey;
        option.textContent = event.eventKey ? `${event.name} (${event.eventKey})` : event.name;
        option.selected = event.eventKey === state.filters.eventKey;
        eventFilter.appendChild(option);
    });

    teamSearch.value = state.filters.teamQuery || "";
    matchFilter.value = state.filters.matchNumber || "";
    typeFilter.value = state.filters.type || "all";
    sortSelect.value = state.filters.sortBy || "match-type";

    eventFilter.addEventListener("change", async () => {
        state.filters.eventKey = eventFilter.value;
        state.selectedEntryId = null;
        await loadTeamsForEvent(state);
        renderAll(state);
    });

    teamSearch.addEventListener("input", () => {
        state.filters.teamQuery = teamSearch.value.trim().toLowerCase();
        renderTableSection(state);
    });

    typeFilter.addEventListener("change", () => {
        state.filters.type = typeFilter.value;
        renderTableSection(state);
    });

    matchFilter.addEventListener("input", () => {
        state.filters.matchNumber = matchFilter.value.trim();
        renderTableSection(state);
    });

    sortSelect.addEventListener("change", () => {
        state.filters.sortBy = sortSelect.value;
        renderTableSection(state);
    });

    resetButton.addEventListener("click", () => {
        teamSearch.value = "";
        typeFilter.value = "all";
        matchFilter.value = "";
        sortSelect.value = "match-type";

        state.filters.teamQuery = "";
        state.filters.type = "all";
        state.filters.matchNumber = "";
        state.filters.sortBy = "match-type";

        renderTableSection(state);
    });

    exportButton.addEventListener("click", () => exportCsv(state));

    const powerBiButton = document.getElementById("export-powerbi");
    if (powerBiButton) {
        powerBiButton.addEventListener("click", () => exportPowerBi(state));
    }

    const shareButton = document.getElementById("btn-share-data");
    if (shareButton) {
        shareButton.addEventListener("click", async () => {
            const { openShareModal } = await import("./components/share-modal.js");
            const filteredRows = getFilteredAndSortedRows(state);
            const eventName = state.filters.eventKey || "All Events";
            openShareModal({
                defaultTitle: `Scouting Data - ${eventName}`,
                resourceType: "all_data",
                eventKey: state.filters.eventKey || null,
                payloadProvider: () => {
                    return {
                        resourceType: "all_data",
                        targetEventKey: state.filters.eventKey || null,
                        queryConfig: {
                            eventKey: state.filters.eventKey,
                            teamQuery: state.filters.teamQuery,
                            type: state.filters.type,
                            matchNumber: state.filters.matchNumber,
                            sortBy: state.filters.sortBy
                        },
                        snapshotData: {
                            eventKey: state.filters.eventKey,
                            totalRows: filteredRows.length,
                            rows: filteredRows.slice(0, 500)
                        }
                    };
                }
            });
        });
    }
}

function renderAll(state) {
    renderMetrics(state);
    renderTableSection(state);
}

function renderMetrics(state) {
    const list = state.entries;
    const pitList = list.filter(e => e.type === "Pit");
    const matchList = list.filter(e => e.type === "Match");
    const qualList = list.filter(e => e.type === "Qualitative");

    document.getElementById("all-entry-count").textContent = list.length.toString();
    document.getElementById("pit-entry-count").textContent = pitList.length.toString();
    document.getElementById("match-entry-count").textContent = matchList.length.toString();
    document.getElementById("qual-entry-count").textContent = qualList.length.toString();
}

function getFilteredAndSortedRows(state) {
    let rows = state.entries.slice();

    // 1. Event filter
    if (state.filters.eventKey) {
        rows = rows.filter(e => e.eventKey === state.filters.eventKey);
    }

    // 2. Type filter
    if (state.filters.type !== "all") {
        rows = rows.filter(e => e.type.toLowerCase() === state.filters.type);
    }

    // 3. Team Search
    if (state.filters.teamQuery) {
        rows = rows.filter(e => {
            const teamNum = String(e.targetTeamNumber);
            const teamObj = state.teamsByNumber.get(e.targetTeamNumber) || null;
            const teamName = teamObj ? (teamObj.nickname || teamObj.name || "").toLowerCase() : "";
            return teamNum.includes(state.filters.teamQuery) || teamName.includes(state.filters.teamQuery);
        });
    }

    // 4. Match Number
    if (state.filters.matchNumber) {
        const matchNumFilter = parseInt(state.filters.matchNumber, 10);
        if (!isNaN(matchNumFilter)) {
            rows = rows.filter(e => {
                const num = extractMatchNumber(e.matchNumber, e.matchKey);
                return num === matchNumFilter;
            });
        }
    }

    // 5. Sorting
    rows.sort((a, b) => {
        if (state.filters.sortBy === "newest") {
            return new Date(b.createdAt) - new Date(a.createdAt);
        }
        if (state.filters.sortBy === "oldest") {
            return new Date(a.createdAt) - new Date(b.createdAt);
        }
        if (state.filters.sortBy === "team") {
            if (a.targetTeamNumber !== b.targetTeamNumber) {
                return a.targetTeamNumber - b.targetTeamNumber;
            }
            if (a.matchPlayedTime !== null && b.matchPlayedTime !== null && a.matchPlayedTime !== undefined && b.matchPlayedTime !== undefined) {
                return a.matchPlayedTime - b.matchPlayedTime;
            }
            const aEvent = a.rawEventKey || a.eventKey || "";
            const bEvent = b.rawEventKey || b.eventKey || "";
            if (aEvent !== bEvent) {
                return aEvent.localeCompare(bEvent);
            }
            return (a.matchNumber || 0) - (b.matchNumber || 0);
        }
        
        // Default: match-type
        if (a.matchPlayedTime !== null && b.matchPlayedTime !== null && a.matchPlayedTime !== undefined && b.matchPlayedTime !== undefined) {
            if (a.matchPlayedTime !== b.matchPlayedTime) {
                return a.matchPlayedTime - b.matchPlayedTime;
            }
        } else {
            const aEvent = a.rawEventKey || a.eventKey || "";
            const bEvent = b.rawEventKey || b.eventKey || "";
            if (aEvent !== bEvent) {
                return aEvent.localeCompare(bEvent);
            }
            const aMatch = a.matchNumber !== null ? a.matchNumber : 0;
            const bMatch = b.matchNumber !== null ? b.matchNumber : 0;
            if (aMatch !== bMatch) {
                return aMatch - bMatch;
            }
        }
        if (a.type !== b.type) {
            return a.type.localeCompare(b.type);
        }
        return a.targetTeamNumber - b.targetTeamNumber;
    });

    return rows;
}

function renderTableSection(state) {
    const table = document.getElementById("data-table");
    const body = table.querySelector("tbody");
    const countBadge = document.getElementById("table-count");
    const statusText = document.getElementById("filter-status");

    const rows = getFilteredAndSortedRows(state);
    
    countBadge.textContent = `${rows.length} entries`;
    statusText.textContent = summarizeFilterStatus(state, rows.length);
    body.innerHTML = "";

    const showEvent = !state.filters.eventKey;
    const thEvent = document.getElementById("th-all-data-event");
    if (thEvent) thEvent.style.display = showEvent ? "" : "none";

    if (!rows.length) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = showEvent ? 5 : 4;
        td.textContent = t('all_data.no_entries_match_the_current_filters', "No entries match the current filters.");
        tr.appendChild(td);
        body.appendChild(tr);
        renderDetail(state, null);
        return;
    }

    // Auto-select row if selectedEntryId matches an entry in rows (or matches by originalId / raw id)
    if (state.selectedEntryId) {
        const found = rows.find(r => r.id === state.selectedEntryId || String(r.originalId) === String(state.selectedEntryId) || `match-${r.originalId}` === String(state.selectedEntryId) || `pit-${r.originalId}` === String(state.selectedEntryId) || `qual-${r.originalId}` === String(state.selectedEntryId));
        if (found) {
            state.selectedEntryId = found.id;
        } else if (!rows.some(r => r.id === state.selectedEntryId)) {
            state.selectedEntryId = rows[0].id;
        }
    } else if (!state.selectedEntryId || !rows.some(r => r.id === state.selectedEntryId)) {
        state.selectedEntryId = rows[0].id;
    }

    rows.forEach(row => {
        const tr = document.createElement("tr");
        tr.className = "clickable-row";
        if (row.id === state.selectedEntryId) {
            tr.classList.add("selected");
        }

        const teamObj = state.teamsByNumber.get(row.targetTeamNumber) || null;
        const name = teamObj ? (teamObj.nickname || teamObj.name) : null;
        const formattedNum = teamObj ? Obsidianscout.formatTeam(teamObj.teamKey, teamObj.teamNumber) : row.targetTeamNumber;
        const teamLabel = name ? `${formattedNum} ${name}` : `${formattedNum}`;

        const matchLabel = getMatchLabel(row.matchKey, row.matchNumber);
        
        // Add cells
        const tdTeam = document.createElement("td");
        tdTeam.textContent = teamLabel;
        if (row.hasDiscrepancy) {
            const warnSpan = document.createElement("span");
            warnSpan.className = "material-symbols-outlined";
            warnSpan.textContent = "warning";
            warnSpan.style.fontSize = "1em";
            warnSpan.style.marginLeft = "4px";
            warnSpan.style.color = "#eab308";
            warnSpan.style.fontWeight = "bold";
            warnSpan.title = "Discrepancy detected between partner teams: " + (row.conflictingTeams || []).join(", ");
            tdTeam.appendChild(warnSpan);
        }
        tr.appendChild(tdTeam);

        if (showEvent) {
            const eventLabel = row.isPrescout
                ? (row.rawEventKey ? `Prescout (${row.rawEventKey})` : "Prescout")
                : (row.eventKey || "--");
            appendCell(tr, eventLabel);
        }

        appendCell(tr, matchLabel);
        appendTypeCell(tr, row.type);
        appendCell(tr, formatDateTime(row.createdAt));

        tr.addEventListener("click", () => {
            state.selectedEntryId = row.id;
            // Highlight selected row
            table.querySelectorAll("tbody tr").forEach(el => el.classList.remove("selected"));
            tr.classList.add("selected");
            renderDetail(state, row);
        });

        body.appendChild(tr);
    });

    const activeEntry = rows.find(r => r.id === state.selectedEntryId) || null;
    renderDetail(state, activeEntry);

    setTimeout(() => {
        const selectedEl = table.querySelector("tbody tr.selected");
        if (selectedEl) {
            selectedEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
    }, 50);
}

function renderDetail(state, entry) {
    const container = document.getElementById("entry-detail");
    const title = document.getElementById("detail-title");
    const status = document.getElementById("detail-status");

    container.innerHTML = "";
    if (!entry) {
        title.textContent = "Select an entry";
        status.textContent = "No entry selected";
        const notice = document.createElement("p");
        notice.className = "notice";
        notice.textContent = "Choose an entry from the list to inspect its configuration-driven answers and notes.";
        container.appendChild(notice);
        return;
    }

    const teamObj = state.teamsByNumber.get(entry.targetTeamNumber) || null;
    const name = teamObj ? (teamObj.nickname || teamObj.name) : null;
    const formattedNum = teamObj ? Obsidianscout.formatTeam(teamObj.teamKey, teamObj.teamNumber) : entry.targetTeamNumber;
    const teamLabel = name ? `${formattedNum} ${name}` : `${formattedNum}`;

    title.textContent = `${entry.type} Entry: ${teamLabel}`;
    status.textContent = `Scouted by ${Obsidianscout.formatScouter(entry)}`;

    const canManageAll = state.currentUser && (Obsidianscout.isAdmin(state.currentUser.role) || Obsidianscout.isSuperAdmin(state.currentUser.role));
    if (canManageAll) {
        const entryTypeLower = (entry.type || "").toLowerCase();
        const typeKey = entryTypeLower === 'pit' ? 'pit' : (entryTypeLower.startsWith('qual') ? 'qual' : 'match');
        const configKey = typeKey === 'pit' ? 'pit' : (typeKey === 'qual' ? 'qualitative' : 'match');

        const actionRow = document.createElement("div");
        actionRow.className = "row gap-8 mb-16 wrap align-center";
        actionRow.style.cssText = "padding-bottom: 12px; border-bottom: 1px solid var(--border-color, #27272a);";
        actionRow.innerHTML = `
            <button id="btn-edit-all-entry" class="btn secondary btn-sm" style="display:inline-flex; align-items:center; gap:6px; cursor:pointer;">
                <span class="material-symbols-outlined" style="font-size:16px;">edit</span> Edit Entry
            </button>
            <button id="btn-delete-all-entry" class="btn danger btn-sm" style="display:inline-flex; align-items:center; gap:6px; cursor:pointer; background:rgba(239, 68, 68, 0.15); color:#f87171; border:1px solid rgba(239, 68, 68, 0.3);">
                <span class="material-symbols-outlined" style="font-size:16px;">delete</span> Delete Entry
            </button>
        `;
        actionRow.querySelector("#btn-edit-all-entry").addEventListener("click", () => {
            const cfg = state.configs[configKey];
            Obsidianscout.openEditEntryModal({
                type: typeKey,
                fields: cfg ? cfg.fields || [] : [],
                entry: entry,
                onSaved: async () => {
                    if (typeof state.reload === 'function') await state.reload();
                }
            });
        });
        actionRow.querySelector("#btn-delete-all-entry").addEventListener("click", () => {
            Obsidianscout.confirmAndDeleteEntry(entry, typeKey, async () => {
                state.selectedEntryId = null;
                if (typeof state.reload === 'function') await state.reload();
            });
        });
        container.appendChild(actionRow);
    }

    if (entry.hasDiscrepancy) {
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
                        Different scouting data exists for this entry from partner teams: <strong>${(entry.conflictingTeams || []).join(", ")}</strong>.
                    </div>
                    ${canManageAll ? `<button id="btn-resolve-conflict" class="btn primary btn-sm" style="margin-top:8px; background:#eab308; color:#0f172a; font-weight:700; border:none; padding:5px 12px; border-radius:var(--radius-sm); cursor:pointer; font-size:0.8rem;">
                        <span class="material-symbols-outlined">bolt</span> Resolve Discrepancy
                    </button>` : ""}
                </div>
            </div>
        `;
        const resolveBtn = warnBanner.querySelector("#btn-resolve-conflict");
        if (resolveBtn) {
            resolveBtn.addEventListener("click", () => {
                const conflicting = state.entries.filter(e =>
                    e.type === entry.type &&
                    e.targetTeamNumber === entry.targetTeamNumber &&
                    e.eventKey === entry.eventKey &&
                    (e.type === "Pit" || e.matchNumber === entry.matchNumber)
                );
                const configKey = entry.type.toLowerCase();
                const config = state.configs[configKey];
                Obsidianscout.openConflictResolutionModal({
                    type: entry.type.toLowerCase(),
                    fields: config ? config.fields || [] : [],
                    conflictingEntries: conflicting.length > 0 ? conflicting : [entry],
                    onResolved: () => {
                        if (typeof state.reload === 'function') state.reload();
                    }
                });
            });
        }
        container.appendChild(warnBanner);
    }

    // Match video (TBA), loaded in the background so the detail view isn't held up.
    if (entry.matchKey && typeof Obsidianscout.appendEntryMatchVideo === "function") {
        const videoSlot = document.createElement("div");
        videoSlot.className = "entry-match-video";
        container.appendChild(videoSlot);
        Obsidianscout.appendEntryMatchVideo(videoSlot, entry);
    }

    // Meta Group
    const metaGroup = document.createElement("div");
    metaGroup.className = "pit-detail-group";
    const metaTitle = document.createElement("h3");
    metaTitle.textContent = "Metadata";
    metaGroup.appendChild(metaTitle);

    metaGroup.appendChild(buildDetailItem("Event", entry.eventKey || "N/A"));
    metaGroup.appendChild(buildDetailItem("Scouted by", Obsidianscout.formatScouter(entry)));
    metaGroup.appendChild(buildDetailItem("Match", entry.matchNumber !== null ? getMatchLabel(entry.matchKey, entry.matchNumber) : "N/A"));
    metaGroup.appendChild(buildDetailItem("Created At", formatDateTime(entry.createdAt)));
    container.appendChild(metaGroup);

    // Voice scouting transcript and actions, when the entry was dictated.
    const voiceLog = entry.data && Array.isArray(entry.data.voiceLog) ? entry.data.voiceLog : [];
    if (voiceLog.length) {
        const logGroup = document.createElement("details");
        logGroup.className = "pit-detail-group";
        const summary = document.createElement("summary");
        summary.style.cursor = "pointer";
        summary.textContent = `Voice log (${voiceLog.length})`;
        logGroup.appendChild(summary);
        const labels = { heard: "Heard", action: "Did", question: "Asked", session: "Session" };
        voiceLog.forEach((row) => {
            const line = document.createElement("div");
            line.className = "pit-detail-item";
            const when = document.createElement("span");
            const d = new Date(row.t);
            when.textContent = `${Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString()} ${labels[row.kind] || row.kind}`;
            const what = document.createElement("strong");
            what.textContent = row.text || "";
            line.appendChild(when);
            line.appendChild(what);
            logGroup.appendChild(line);
        });
        container.appendChild(logGroup);
    }

    // Load type configuration
    const configKey = entry.type.toLowerCase();
    const config = state.configs[configKey];
    
    if (!config || !config.fields) {
        const errorMsg = document.createElement("p");
        errorMsg.className = "notice";
        errorMsg.textContent = "No configuration layout found for this type.";
        container.appendChild(errorMsg);
        return;
    }

    const groups = groupFields(config.fields);
    groups.forEach(group => {
        const groupNode = document.createElement("div");
        groupNode.className = "pit-detail-group";

        if (group.title) {
            const groupTitle = document.createElement("h3");
            groupTitle.textContent = group.title;
            groupNode.appendChild(groupTitle);
        }

        group.fields.forEach(field => {
            const value = entry.data ? entry.data[field.id] : undefined;
            const isImage = (field.type === "image" || field.type === "image_upload" || field.type === "photo" || (typeof value === "string" && (value.startsWith("data:image/") || value.startsWith("/api/blobs/"))));
            if (isImage && value) {
                const item = document.createElement("div");
                item.className = "pit-detail-item";
                const label = document.createElement("span");
                label.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label;
                item.appendChild(label);

                const imageCard = document.createElement("div");
                imageCard.style.cssText = "margin-top:6px;padding:8px;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.1);border-radius:var(--radius);display:flex;flex-direction:column;align-items:center;gap:6px;";
                const imgEl = document.createElement("img");
                imgEl.src = value;
                imgEl.style.cssText = "max-width:100%;max-height:200px;object-fit:contain;border-radius:var(--radius);cursor:pointer;";
                imgEl.title = "Click to inspect full image";
                imgEl.addEventListener("click", () => {
                    Obsidianscout.showImageModal(value, `${(window.Obsidianscout && typeof Obsidianscout.localize === 'function' ? Obsidianscout.localize(field.label) : field.label)} - Team ${entry.targetTeamNumber}`);
                });
                imageCard.appendChild(imgEl);
                item.appendChild(imageCard);
                groupNode.appendChild(item);
            } else {
                const item = buildDetailItem(
                    (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label,
                    formatFieldValue(field, value, (entry.type || "").toLowerCase() === "match")
                );
                groupNode.appendChild(item);
            }
        });

        if (group.fields.length) {
            container.appendChild(groupNode);
        }
    });
}

function groupFields(fields) {
    const groups = [];
    let current = { title: "", fields: [] };
    fields.forEach((field) => {
        if (field.type === "section") {
            if (current.title || current.fields.length) {
                groups.push(current);
            }
            current = { 
                title: (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label, 
                fields: [] 
            };
            return;
        }
        if (!RESERVED_FIELDS.has(field.id)) {
            current.fields.push(field);
        }
    });
    if (current.title || current.fields.length) {
        groups.push(current);
    }
    return groups;
}

function calculateFieldPoints(field, value) {
    if (!field || value === null || value === undefined || value === "") {
        return 0;
    }
    const type = String(field.type || "").toLowerCase();
    if (type === "counter" || type === "number" || type === "rating") {
        const num = Number(value);
        if (isNaN(num)) return 0;
        const ptsPer = Number(field.pointsPer || 0);
        return num * ptsPer;
    }
    if (type === "checkbox") {
        const enabled = value === true || value === "true" || value === 1 || value === "1";
        if (!enabled) return 0;
        return Number(field.pointsPer || 0);
    }
    if (type === "select") {
        const options = field.options || [];
        const opt = options.find(o => o.value === value || o.label === value);
        if (!opt || opt.points === undefined || opt.points === null) return 0;
        return Number(opt.points) || 0;
    }
    return 0;
}

function formatFieldValue(field, value, isMatch = false) {
    if (value === null || value === undefined || value === "") {
        return "--";
    }
    if (field.type === "image" || field.type === "image_upload" || field.type === "photo" || (typeof value === "string" && (value.startsWith("data:image/") || value.startsWith("/api/blobs/")))) {
        return "📷 [Photo]";
    }
    let displayVal;
    if (field.type === "checkbox") {
        displayVal = value ? "Yes" : "No";
    } else if (field.type === "select") {
        const options = field.options || [];
        const opt = options.find(o => o.value === value || o.label === value);
        if (opt) {
            displayVal = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(opt.label) : opt.label;
        } else {
            displayVal = String(value);
        }
    } else {
        displayVal = String(value);
    }

    if (isMatch) {
        const pts = calculateFieldPoints(field, value);
        if (pts !== 0) {
            const formattedPts = Number.isInteger(pts) ? String(pts) : String(Number(pts.toFixed(2)));
            const unit = Math.abs(pts) === 1 ? "pt" : "pts";
            return `${displayVal} (${formattedPts} ${unit})`;
        }
    }

    return displayVal;
}

function buildDetailItem(label, value) {
    const item = document.createElement("div");
    item.className = "pit-detail-item";
    const span = document.createElement("span");
    span.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = value;
    item.appendChild(span);
    item.appendChild(strong);
    return item;
}

function appendCell(tr, text) {
    const td = document.createElement("td");
    td.textContent = text;
    tr.appendChild(td);
}

function appendTypeCell(tr, type) {
    const td = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `status-badge ${type === "Pit" ? "complete" : type === "Match" ? "missing" : "warning"}`;
    // Add custom styling class/override for qualitative if needed
    badge.textContent = type;
    td.appendChild(badge);
    tr.appendChild(td);
}

function formatDateTime(value) {
    if (!value) return "--";
    const date = new Date(value);
    if (isNaN(date.getTime())) return "--";
    return date.toLocaleString();
}

function summarizeFilterStatus(state, count) {
    const parts = [`${count} visible`];
    if (state.filters.type !== "all") {
        parts.push(`type: ${state.filters.type}`);
    }
    if (state.filters.teamQuery) {
        parts.push(`search: ${state.filters.teamQuery}`);
    }
    if (state.filters.matchNumber) {
        parts.push(`match: ${state.filters.matchNumber}`);
    }
    return parts.join(" | ");
}

function exportCsv(state) {
    const rows = getFilteredAndSortedRows(state);
    const header = ["Team Number", "Team Name", "Match Number", "Type", "Scouted By", "Updated At", "Details"];
    const csvRows = [header];

    rows.forEach(row => {
        const teamObj = state.teamsByNumber.get(row.targetTeamNumber) || null;
        const teamName = teamObj ? (teamObj.nickname || teamObj.name || "") : "";
        const matchNum = row.matchNumber !== null ? String(row.matchNumber) : "N/A";
        const typeLabel = row.type;
        const scouter = Obsidianscout.formatScouter(row);
        const updatedAt = formatDateTime(row.createdAt);

        // Gather all configuration-driven key-values for details
        const configKey = row.type.toLowerCase();
        const config = state.configs[configKey];
        const detailsList = [];

        if (config && config.fields) {
            config.fields.forEach(field => {
                if (field.type !== "section" && !RESERVED_FIELDS.has(field.id)) {
                    const val = row.data ? row.data[field.id] : undefined;
                    if (val !== undefined && val !== null && val !== "") {
                        const label = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label;
                        const formatted = formatFieldValue(field, val, (row.type || "").toLowerCase() === "match");
                        detailsList.push(`${label}: ${formatted}`);
                    }
                }
            });
        }

        const detailsStr = detailsList.join(" | ");
        const formattedNum = teamObj ? Obsidianscout.formatTeam(teamObj.teamKey, teamObj.teamNumber) : row.targetTeamNumber;
        csvRows.push([formattedNum, teamName, matchNum, typeLabel, scouter, updatedAt, detailsStr]);
    });

    const csvText = csvRows.map(row => row.map(csvCell).join(",")).join("\r\n");
    const blob = new Blob([csvText], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `all-scouting-data-${state.filters.eventKey || "all"}.csv`;
    link.click();
    URL.revokeObjectURL(url);
}

/**
 * Power BI export of the filtered rows: one row per entry, one column per field.
 * Each form's fields get their own prefixed columns ("Match - ...", "Pit - ...", "Qual - ...")
 * so fields that share an id across forms stay separate.
 */
function exportPowerBi(state) {
    const PBI = window.ObsidianscoutPowerBI;
    if (!PBI) return;
    const rows = getFilteredAndSortedRows(state);

    const columns = [
        { name: "Entry ID", type: "text" },
        { name: "Type", type: "text" },
        { name: "Event Key", type: "text" },
        { name: "Prescout", type: "boolean" },
        { name: "Match Key", type: "text" },
        { name: "Match Number", type: "number" },
        { name: "Team Number", type: "number" },
        { name: "Team Key", type: "text" },
        { name: "Team Name", type: "text" },
        { name: "Scouted By", type: "text" },
        { name: "Scouting Team", type: "number" },
        { name: "Created At", type: "datetime" },
        { name: "Match Played At", type: "datetime" },
        { name: "Has Discrepancy", type: "boolean" }
    ];

    const sections = [
        { type: "Match", key: "match", prefix: "Match" },
        { type: "Pit", key: "pit", prefix: "Pit" },
        { type: "Qualitative", key: "qualitative", prefix: "Qual" }
    ];
    const valueGetters = [];
    sections.forEach((section) => {
        const config = state.configs[section.key];
        const fields = PBI.exportableFields(config && config.fields, RESERVED_FIELDS);
        const isMatch = section.key === "match";
        fields.forEach((field) => {
            columns.push({ name: `${section.prefix} - ${PBI.localize(field.label || field.id)}`, type: PBI.fieldColumnType(field) });
            valueGetters.push((row) => row.type === section.type ? PBI.fieldValue(field, row.data ? row.data[field.id] : undefined) : null);
            if (isMatch && PBI.fieldScores(field)) {
                columns.push({ name: `${section.prefix} - ${PBI.localize(field.label || field.id)} Points`, type: "number" });
                valueGetters.push((row) => row.type === section.type && row.data ? calculateFieldPoints(field, row.data[field.id]) : null);
            }
        });
        if (isMatch && fields.some((f) => PBI.fieldScores(f))) {
            columns.push({ name: "Match - Total Score", type: "number" });
            valueGetters.push((row) => {
                if (row.type !== section.type || !row.data) return null;
                return fields.reduce((sum, f) => sum + calculateFieldPoints(f, row.data[f.id]), 0);
            });
        }
    });

    const tableRows = rows.map((row) => {
        const teamObj = state.teamsByNumber.get(row.targetTeamNumber) || null;
        return [
            row.originalId,
            row.type,
            row.isPrescout ? row.rawEventKey : row.eventKey,
            !!row.isPrescout,
            row.matchKey,
            row.matchNumber,
            row.targetTeamNumber,
            teamObj ? teamObj.teamKey : "",
            teamObj ? (teamObj.nickname || teamObj.name || "") : "",
            Obsidianscout.formatScouter(row),
            row.ownerTeamNumber,
            row.createdAt,
            row.matchPlayedTime,
            !!row.hasDiscrepancy
        ].concat(valueGetters.map((get) => get(row)));
    });

    PBI.download(`all-scouting-data-${state.filters.eventKey || "all"}`, columns, tableRows, "AllScoutingData");
}

function csvCell(value) {
    let text = value === null || value === undefined ? "" : String(value);
    // Spreadsheets run cells starting with = + - @ as formulas; show them as text instead.
    if (/^[=+\-@\t\r]/.test(text) && !/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(text)) text = "'" + text;
    return `"${text.replace(/"/g, '""')}"`;
}

function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}

function getMatchLabel(matchKey, matchNumber) {
    if (matchNumber === null || matchNumber === undefined) {
        return "N/A";
    }
    if (!matchKey) {
        return `${t("matches.match", "Match")} ${matchNumber}`;
    }
    const parts = matchKey.split('_');
    if (parts.length < 2) {
        return `${t("matches.match", "Match")} ${matchNumber}`;
    }
    const suffix = parts[parts.length - 1].toLowerCase();
    
    if (suffix.startsWith('practice')) {
        return `${t("matches.comp.practice", "Practice")} ${t("matches.match", "Match")} ${matchNumber}`;
    } else if (suffix.startsWith('qm') || suffix.startsWith('qual')) {
        return `${t("matches.comp.qm", "Qualification")} ${t("matches.match", "Match")} ${matchNumber}`;
    } else if (suffix.startsWith('sf') || suffix.startsWith('qf') || suffix.startsWith('f') || suffix.startsWith('ef') || suffix.startsWith('playoff')) {
        return `${t("matches.comp.playoff", "Playoff")} ${t("matches.match", "Match")} ${matchNumber}`;
    }
    
    return `${t("matches.match", "Match")} ${matchNumber}`;
}

function extractMatchNumber(matchNumber, matchKey) {
    if (matchNumber !== null && matchNumber !== undefined && !isNaN(Number(matchNumber))) {
        return Number(matchNumber);
    }
    if (matchKey) {
        const m = String(matchKey).match(/_qm(\d+)/i) || String(matchKey).match(/qm(\d+)/i) || String(matchKey).match(/(\d+)$/);
        if (m) return parseInt(m[1], 10);
    }
    return null;
}
