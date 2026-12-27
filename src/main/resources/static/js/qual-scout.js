function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}

let originalMainContentHTML = "";
let mainContentWrapper = null;
let mainContent = null;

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
    Obsidianscout.keepScreenAwake();

    mainContent = document.querySelector(".main-content");
    if (mainContent) {
        const siblings = Array.from(mainContent.children).filter(child => !child.classList.contains("banner-container"));
        mainContentWrapper = document.createElement("div");
        mainContentWrapper.id = "qual-scout-wrapper";
        siblings.forEach(child => mainContentWrapper.appendChild(child));
        mainContent.appendChild(mainContentWrapper);
        originalMainContentHTML = mainContentWrapper.innerHTML;
        await loadQualScoutPageData(me);
    }
});

async function loadQualScoutPageData(me) {
    if (!mainContentWrapper) return;
    Obsidianscout.showLoadingSpinner(mainContentWrapper, "Loading qualitative scouting form...");

    try {
        const settingsResponse = await Obsidianscout.request("/api/settings");
        const settings = settingsResponse.settings;
        const eventKey = Obsidianscout.resolveEventKey(settings);
        
        const config = await Obsidianscout.request("/api/qual-config");

        // Restore original HTML
        mainContentWrapper.innerHTML = originalMainContentHTML;
        if (Obsidianscout.translateRebuiltPage) Obsidianscout.translateRebuiltPage();

        // Re-query elements
        const form = document.getElementById("scouting-form");
        if (form) {
            form.noValidate = true;
        }
        const fieldContainer = document.getElementById("form-fields");
        const submitButton = document.getElementById("scout-submit");
        const teamSelect = document.getElementById("team-select");
        const matchSelect = document.getElementById("match-select");
        const timezoneBadge = document.getElementById("timezone-badge");
        const eventBadge = document.getElementById("event-badge");
        const clearButton = document.getElementById("scout-clear");
        const formBlocked = document.getElementById("form-blocked");

        const eventTz = await Obsidianscout.getEventTimezone(eventKey);
        if (timezoneBadge) {
            timezoneBadge.textContent = eventTz;
        }
        if (eventBadge) {
            eventBadge.textContent = eventKey || "Not set";
        }

        let entryCache = [];
        // Id of the scout's own saved entry shown in the team form; saving then updates it instead of adding another.
        // (Alliance cards keep theirs in data-entry-id.)
        let loadedEntryId = null;
        let matches = [];

        const dataBundle = await loadTeamsAndMatches(eventKey, teamSelect, matchSelect, eventTz);
        matches = dataBundle.matches;
        const teams = dataBundle.teams;

        entryCache = await loadEntryCache();

        let currentScope = "team"; // "team" | "red" | "blue" | "both"
        let currentAllianceTeams = [];

        const scopeButtons = document.querySelectorAll(".scope-btn");
        const teamFieldContainer = document.getElementById("team-field-container");

        function parseTeamNumber(key) {
            if (!key) return null;
            const cleaned = String(key).replace(/^(frc|ftc)/i, '').trim();
            const num = parseInt(cleaned, 10);
            return isNaN(num) ? null : num;
        }

        function getAllianceTeamsForMatch(match, scope) {
            if (!match) return [];
            const list = [];
            if (scope === "red" || scope === "both") {
                (match.redTeams || []).forEach((tKey, idx) => {
                    const num = parseTeamNumber(tKey);
                    if (num) {
                        const tObj = teams.find(t => t.teamNumber === num);
                        list.push({
                            teamNumber: num,
                            teamKey: tKey,
                            alliance: "red",
                            posLabel: `Red ${idx + 1}`,
                            nickname: tObj ? (tObj.nickname || tObj.name || "") : ""
                        });
                    }
                });
            }
            if (scope === "blue" || scope === "both") {
                (match.blueTeams || []).forEach((tKey, idx) => {
                    const num = parseTeamNumber(tKey);
                    if (num) {
                        const tObj = teams.find(t => t.teamNumber === num);
                        list.push({
                            teamNumber: num,
                            teamKey: tKey,
                            alliance: "blue",
                            posLabel: `Blue ${idx + 1}`,
                            nickname: tObj ? (tObj.nickname || tObj.name || "") : ""
                        });
                    }
                });
            }
            return list;
        }

        // Match predictions game: the scout's red / blue call for the selected match (hidden while it's off).
        const predictionHost = document.getElementById("match-prediction-host");
        const predictionPicker = (predictionHost && window.MatchPredictionPicker)
            ? window.MatchPredictionPicker.mount(predictionHost, { eventKey })
            : null;
        function syncPrediction() {
            if (!predictionPicker) return;
            const key = matchSelect.value;
            predictionPicker.setMatch(key ? matches.find(m => m.matchKey === key) : null);
        }

        const reserved = new Set(["eventKey", "matchKey", "matchNumber", "targetTeamNumber"]);
        const fields = injectSections(config.fields || []);

        function renderSingleTeamView() {
            fieldContainer.innerHTML = "";
            fieldContainer.style.display = "";
            fields
                .filter((field) => !reserved.has(field.id))
                .forEach((field) => {
                    const node = buildField(field);
                    if (node) fieldContainer.appendChild(node);
                });

            if ((config.enableRobotRoleCollection || config.enable_robot_role_collection)) {
                const roleNode = buildRobotRoleCollectionField();
                fieldContainer.appendChild(roleNode);
            }
        }

        function renderAllianceAllTeamsView() {
            fieldContainer.innerHTML = "";
            fieldContainer.style.display = "block";
            if (!currentAllianceTeams.length) return;

            const gridContainer = document.createElement("div");
            gridContainer.className = "alliance-teams-grid";

            currentAllianceTeams.forEach(team => {
                const isRed = team.alliance === "red";
                const teamCard = document.createElement("div");
                teamCard.className = "card alliance-team-card";
                teamCard.dataset.teamNumber = team.teamNumber;
                teamCard.style.background = "rgba(255, 255, 255, 0.03)";
                teamCard.style.border = isRed ? "1px solid rgba(239, 68, 68, 0.35)" : "1px solid rgba(59, 130, 246, 0.35)";
                teamCard.style.borderRadius = "var(--radius)";
                teamCard.style.overflow = "hidden";
                teamCard.style.boxShadow = isRed ? "0 4px 16px rgba(239, 68, 68, 0.08)" : "0 4px 16px rgba(59, 130, 246, 0.08)";

                const header = document.createElement("div");
                header.style.cssText = `display:flex;align-items:center;justify-content:space-between;padding:12px 18px;background:${isRed ? 'rgba(239,68,68,0.12)' : 'rgba(59,130,246,0.12)'};border-bottom:1px solid ${isRed ? 'rgba(239,68,68,0.25)' : 'rgba(59,130,246,0.25)'};`;
                const nick = team.nickname ? `<span style="font-weight:normal;opacity:0.85;margin-left:4px;">(${team.nickname})</span>` : "";
                header.innerHTML = `
                    <div style="display:flex;align-items:center;gap:10px;">
                        <span class="badge" style="background:${isRed ? '#ef4444' : '#3b82f6'};color:#fff;font-weight:bold;font-size:12px;padding:3px 8px;border-radius:var(--radius-sm);">${team.posLabel}</span>
                        <span style="font-size:15px;font-weight:bold;color:var(--text);">Team ${team.teamNumber}${nick}</span>
                    </div>
                `;
                teamCard.appendChild(header);

                const body = document.createElement("div");
                body.className = "form-grid";
                body.style.padding = "16px";

                fields
                    .filter((field) => !reserved.has(field.id))
                    .forEach((field) => {
                        const node = buildField(field);
                        if (node) body.appendChild(node);
                    });

                if ((config.enableRobotRoleCollection || config.enable_robot_role_collection)) {
                    body.appendChild(buildRobotRoleCollectionField());
                }

                teamCard.appendChild(body);

                // Populate with cached entry if present
                const cached = findOwnEntry(entryCache, eventKey, team.teamNumber, matchSelect.value, me);
                if (cached) {
                    if (cached.id) teamCard.dataset.entryId = cached.id;
                    applyEntryToForm(cached, fields, teamCard);
                }

                gridContainer.appendChild(teamCard);
            });

            fieldContainer.appendChild(gridContainer);
        }

        // Drafts compare against the alliance cards as loaded (saved entries or blank), so only the scout's own
        // changes count as unsaved work.
        async function refreshAllianceState(...args) {
            const result = await loadAllianceState(...args);
            if (typeof Obsidianscout.resetDraftBaseline === "function") Obsidianscout.resetDraftBaseline("qual-scout");
            return result;
        }

        async function loadAllianceState() {
            renderAssignmentChip();
            syncPrediction();
            const selectedMatchKey = matchSelect.value;
            const selectedMatch = matches.find(m => m.matchKey === selectedMatchKey);

            if (currentScope === "both") {
                submitButton.textContent = Obsidianscout.t("qual_scout.save_both_alliances", "Save Both Alliances (6 teams)");
            } else {
                submitButton.textContent = currentScope === "red"
                    ? Obsidianscout.t("qual_scout.save_red_alliance", "Save Red Alliance (3 teams)")
                    : Obsidianscout.t("qual_scout.save_blue_alliance", "Save Blue Alliance (3 teams)");
            }

            if (!selectedMatch) {
                currentAllianceTeams = [];
                fieldContainer.innerHTML = "";
                formBlocked.textContent = Obsidianscout.t('qual_scout.select_match_to_load_alliance', 'Select a match above to start qualitative alliance scouting.');
                setFormEnabled(form, formBlocked, false);
                return;
            }

            currentAllianceTeams = getAllianceTeamsForMatch(selectedMatch, currentScope);
            if (!currentAllianceTeams.length) {
                currentAllianceTeams = [];
                fieldContainer.innerHTML = "";
                formBlocked.textContent = Obsidianscout.t('qual_scout.no_teams_in_match', 'No teams found for this match alliance.');
                setFormEnabled(form, formBlocked, false);
                return;
            }

            setFormEnabled(form, formBlocked, true);
            renderAllianceAllTeamsView();
        }

        function collectAllianceEntries() {
            const selectedMatch = matches.find(m => m.matchKey === matchSelect.value);
            const matchNumberRaw = selectedMatch ? selectedMatch.matchNumber : "";
            const matchNum = matchNumberRaw ? Number(matchNumberRaw) : null;
            const entries = [];
            for (const t of currentAllianceTeams) {
                const teamCard = fieldContainer.querySelector(`[data-team-number='${t.teamNumber}']`);
                if (!teamCard) continue;
                const data = buildPayload(config.fields, teamCard);
                if (!data) return null; // Validation failed inside buildPayload
                entries.push({
                    ...data,
                    eventKey: eventKey,
                    targetTeamNumber: t.teamNumber,
                    matchKey: matchSelect.value,
                    matchNumber: matchNum,
                    type: "qual-scout"
                });
            }
            return entries;
        }

        let lastSelectedTeam = teamSelect ? (teamSelect.value || "") : "";
        let lastSelectedMatch = matchSelect ? (matchSelect.value || "") : "";

        if (scopeButtons && scopeButtons.length > 0) {
            scopeButtons.forEach(btn => {
                btn.addEventListener("click", () => switchScope(btn.dataset.scope));
            });
        }

        async function switchScope(newScope) {
            if (!newScope || newScope === currentScope) return;

            currentScope = newScope;
            scopeButtons.forEach(b => {
                const isActive = b.dataset.scope === currentScope;
                b.classList.toggle("active", isActive);
                b.classList.toggle("secondary", !isActive);
            });

            if (currentScope === "team") {
                if (teamFieldContainer) teamFieldContainer.classList.remove("hidden");
                submitButton.textContent = Obsidianscout.t("qual_scout.save_entry", "Save entry");
                renderSingleTeamView();
                updateMatchOptions(matchSelect, matches, eventTz, teamSelect.value, matchSelect.value);
                updateTeamOptions(teamSelect, teams, matchSelect.value, matches, teamSelect.value);
                lastSelectedTeam = teamSelect.value;
                lastSelectedMatch = matchSelect.value;
                await handleSelectionChange();
            } else {
                if (teamFieldContainer) teamFieldContainer.classList.add("hidden");
                const currentMatchVal = matchSelect.value;
                updateMatchOptions(matchSelect, matches, eventTz, null, currentMatchVal);
                lastSelectedMatch = currentMatchVal;
                await refreshAllianceState();
            }
        }

        function populateAllTeamsIfBothSelected() {
            if (currentScope === "team" && teamSelect.value && matchSelect.value) {
                const currentVal = teamSelect.value;
                updateTeamOptions(teamSelect, teams, "", matches, currentVal);
            }
        }

        function populateAllMatchesIfBothSelected() {
            if (currentScope === "team" && teamSelect.value && matchSelect.value) {
                const currentVal = matchSelect.value;
                updateMatchOptions(matchSelect, matches, eventTz, "", currentVal);
            }
        }

        teamSelect.addEventListener("focus", populateAllTeamsIfBothSelected);
        teamSelect.addEventListener("mousedown", populateAllTeamsIfBothSelected);

        teamSelect.addEventListener("change", async () => {
            const wasBothSelected = Boolean(lastSelectedTeam && lastSelectedMatch);
            const chosenTeam = teamSelect.value;
            if (wasBothSelected && chosenTeam) {
                matchSelect.value = "";
            }
            const currentMatch = matchSelect.value;
            updateMatchOptions(matchSelect, matches, eventTz, chosenTeam, currentMatch);
            if (!matchSelect.value) {
                updateTeamOptions(teamSelect, teams, "", matches, chosenTeam);
            }
            lastSelectedTeam = teamSelect.value;
            lastSelectedMatch = matchSelect.value;
            await handleSelectionChange();
        });

        matchSelect.addEventListener("focus", populateAllMatchesIfBothSelected);
        matchSelect.addEventListener("mousedown", populateAllMatchesIfBothSelected);

        matchSelect.addEventListener("change", async () => {
            if (currentScope === "team") {
                const wasBothSelected = Boolean(lastSelectedTeam && lastSelectedMatch);
                const chosenMatch = matchSelect.value;
                if (wasBothSelected && chosenMatch) {
                    teamSelect.value = "";
                }
                const currentTeam = teamSelect.value;
                updateTeamOptions(teamSelect, teams, chosenMatch, matches, currentTeam);
                const activeTeam = teamSelect.value;
                if (!chosenMatch) {
                    updateMatchOptions(matchSelect, matches, eventTz, activeTeam, "");
                } else {
                    updateMatchOptions(matchSelect, matches, eventTz, activeTeam, chosenMatch);
                }
                lastSelectedTeam = teamSelect.value;
                lastSelectedMatch = matchSelect.value;
                await handleSelectionChange();
            } else {
                lastSelectedMatch = matchSelect.value;
                await refreshAllianceState();
            }
        });

        // Initialize single team fields by default
        renderSingleTeamView();

        /** One alliance card's answers, keyed "<team>::<field id>" (every card uses the same field names). */
        function collectAllianceCardData(data) {
            for (const t of currentAllianceTeams) {
                const card = fieldContainer.querySelector(`[data-team-number='${t.teamNumber}']`);
                if (!card || !config || !config.fields) continue;
                config.fields.forEach(f => {
                    const els = card.querySelectorAll(`[name="${CSS.escape(f.id)}"]`);
                    if (!els.length) return;
                    const el = els[0];
                    const key = `${t.teamNumber}::${f.id}`;
                    if (el.type === "checkbox") {
                        data[key] = el.checked;
                    } else if (el.type === "radio") {
                        const checked = Array.from(els).find(r => r.checked);
                        if (checked) data[key] = checked.value;
                    } else if (el.value !== undefined && el.value !== "") {
                        data[key] = el.value;
                    }
                });
            }
            return data;
        }

        function applyAllianceCardData(draft) {
            for (const t of currentAllianceTeams) {
                const card = fieldContainer.querySelector(`[data-team-number='${t.teamNumber}']`);
                if (!card || !config || !config.fields) continue;
                config.fields.forEach(f => {
                    const val = draft[`${t.teamNumber}::${f.id}`];
                    if (val === undefined || val === null) return;
                    const els = card.querySelectorAll(`[name="${CSS.escape(f.id)}"]`);
                    if (!els.length) return;
                    const el = els[0];
                    if (el.type === "checkbox") {
                        el.checked = Boolean(val);
                    } else if (el.type === "radio") {
                        const radio = Array.from(els).find(r => r.value === String(val));
                        if (radio) radio.checked = true;
                    } else {
                        el.value = val;
                        if (f.type === "rating") el.dispatchEvent(new Event("input", { bubbles: true }));
                    }
                });
            }
        }

        function collectCurrentFormData() {
            if (currentScope !== "team") {
                // Alliance view: the scope and match, plus every team card's answers.
                const data = { _scope: currentScope };
                if (matchSelect && matchSelect.value) data._matchKey = matchSelect.value;
                return collectAllianceCardData(data);
            }
            const data = {};
            if (teamSelect && teamSelect.value) data._targetTeamNumber = teamSelect.value;
            if (matchSelect && matchSelect.value) data._matchKey = matchSelect.value;
            if (config && config.fields) {
                config.fields.forEach(f => {
                    const el = form.elements[f.id];
                    if (!el) return;
                    if (el.type === "checkbox") {
                        data[f.id] = el.checked;
                    } else if (el.type === "radio") {
                        const checked = form.querySelector(`input[name="${f.id}"]:checked`);
                        if (checked) data[f.id] = checked.value;
                    } else {
                        data[f.id] = el.value;
                    }
                });
            }
            return data;
        }

        async function applyDraftData(draft) {
            if (!draft) return;
            if (draft._scope && draft._scope !== "team") {
                if (draft._matchKey && matchSelect) {
                    updateMatchOptions(matchSelect, matches, eventTz, null, draft._matchKey);
                    matchSelect.value = draft._matchKey;
                    lastSelectedMatch = matchSelect.value;
                }
                if (currentScope === draft._scope) await refreshAllianceState();
                else await switchScope(draft._scope);
                applyAllianceCardData(draft);
                if (draft._matchKey && (!matchSelect || matchSelect.value !== draft._matchKey)) {
                    return { warning: `Draft restored, but match ${String(draft._matchKey).split("_").pop().toUpperCase()} isn't on the schedule any more. Pick the match before saving.` };
                }
                return null;
            }
            if (draft._targetTeamNumber && teamSelect) {
                teamSelect.value = draft._targetTeamNumber;
                lastSelectedTeam = teamSelect.value;
            }
            if (draft._matchKey && matchSelect) {
                matchSelect.value = draft._matchKey;
                lastSelectedMatch = matchSelect.value;
            }

            const chosenTeam = teamSelect ? teamSelect.value : "";
            const chosenMatch = matchSelect ? matchSelect.value : "";

            if (chosenMatch) {
                updateTeamOptions(teamSelect, teams, chosenMatch, matches, chosenTeam);
            }
            if (chosenTeam) {
                updateMatchOptions(matchSelect, matches, eventTz, chosenTeam, chosenMatch);
            }

            const ready = Boolean(teamSelect && teamSelect.value && matchSelect && matchSelect.value);
            setFormEnabled(form, formBlocked, ready);

            // The draft's team or match may no longer be on the schedule (or the event changed).
            const lost = [];
            if (draft._targetTeamNumber && (!teamSelect || String(teamSelect.value) !== String(draft._targetTeamNumber))) lost.push(`team ${draft._targetTeamNumber}`);
            if (draft._matchKey && (!matchSelect || matchSelect.value !== draft._matchKey)) lost.push(`match ${String(draft._matchKey).split("_").pop().toUpperCase()}`);

            if (config && config.fields) {
                config.fields.forEach(f => {
                    if (draft[f.id] === undefined || draft[f.id] === null) return;
                    const val = draft[f.id];
                    if (f.type === "checkbox") {
                        const el = form.querySelector(`input[name="${f.id}"]`);
                        if (el) el.checked = Boolean(val);
                    } else if (f.type === "radio") {
                        const targetRadio = form.querySelector(`input[name="${f.id}"][value="${val}"]`);
                        if (targetRadio) targetRadio.checked = true;
                    } else if (f.type === "image" || f.type === "image_upload" || f.type === "photo") {
                        const input = form.querySelector(`[name="${f.id}"]`);
                        const container = input ? input.closest(".image-upload-field-container") : null;
                        if (container && typeof container.updateImage === "function") {
                            container.updateImage(val);
                        }
                    } else {
                        const el = form.elements[f.id] || form.querySelector(`[name="${f.id}"]`);
                        if (el) {
                            el.value = val;
                            if (f.type === "rating") {
                                el.dispatchEvent(new Event("input", { bubbles: true }));
                            }
                        }
                    }
                });
            }
            if (lost.length) {
                return { warning: `Draft restored, but ${lost.join(" and ")} ${lost.length > 1 ? "aren't" : "isn't"} on the schedule any more. Pick the team and match before saving.` };
            }
            return null;
        }

        if (typeof Obsidianscout.startDraftAutosave === 'function') {
            Obsidianscout.startDraftAutosave("qual-scout", form, collectCurrentFormData, 15000);
            Obsidianscout.offerDraftRestore("qual-scout", applyDraftData);
        }

        // Support URL query params pre-filling from assignments (e.g. ?match=qm1&scope=red or ?match=qm1&team=254)
        try {
            const urlParams = new URLSearchParams(window.location.search);
            const urlScope = urlParams.get("scope") || urlParams.get("targetAlliance"); // "red", "blue", "both", or "team"
            const urlMatch = urlParams.get("match") || urlParams.get("matchKey");
            const urlMatchNum = urlParams.get("matchNumber");
            const urlTeam = urlParams.get("team") || urlParams.get("targetTeamNumber");

            if (urlScope && (urlScope === "red" || urlScope === "blue" || urlScope === "both")) {
                const scopeBtn = document.querySelector(`.scope-btn[data-scope="${urlScope}"]`);
                if (scopeBtn) {
                    scopeBtn.click();
                }
            }

            if (urlMatch || urlMatchNum || urlTeam) {
                let matchedMatchKey = "";
                if (urlMatch) {
                    const found = matches.find(m => m.matchKey === urlMatch || String(m.matchNumber) === urlMatch);
                    if (found) matchedMatchKey = found.matchKey;
                } else if (urlMatchNum) {
                    const found = matches.find(m => String(m.matchNumber) === urlMatchNum);
                    if (found) matchedMatchKey = found.matchKey;
                }

                let matchedTeamNum = "";
                if (urlTeam) {
                    const found = teams.find(t => String(t.teamNumber) === urlTeam || t.teamKey === urlTeam);
                    if (found) matchedTeamNum = String(found.teamNumber);
                }

                if (matchedMatchKey) {
                    matchSelect.value = matchedMatchKey;
                    if (currentScope === "team") {
                        updateTeamOptions(teamSelect, teams, matchedMatchKey, matches, matchedTeamNum || (teamSelect ? teamSelect.value : ""));
                    }
                }
                if (matchedTeamNum && currentScope === "team" && teamSelect) {
                    teamSelect.value = matchedTeamNum;
                    if (!matchedMatchKey) {
                        updateMatchOptions(matchSelect, matches, eventTz, matchedTeamNum, matchSelect.value);
                    }
                }

                lastSelectedTeam = teamSelect ? teamSelect.value : "";
                lastSelectedMatch = matchSelect ? matchSelect.value : "";

                if (currentScope === "team") {
                    await handleSelectionChange();
                } else {
                    await refreshAllianceState();
                }
            }
        } catch (e) {
            console.warn("Failed to apply URL parameters to qualitative scouting form:", e);
        }

        // Assignments: pre-select the scout's next qualitative assignment and keep advancing after each save.
        function getSelectorRow() {
            return matchSelect.closest(".split") || matchSelect.parentNode;
        }

        function teamSelection(payload) {
            return { teamNumber: payload.targetTeamNumber, matchKey: payload.matchKey, matchNumber: payload.matchNumber };
        }

        function allianceSelection() {
            const opt = matchSelect.value ? matchSelect.selectedOptions[0] : null;
            const num = opt && opt.dataset.matchNumber ? Number(opt.dataset.matchNumber) : null;
            return { matchKey: matchSelect.value || null, matchNumber: num, alliance: currentScope };
        }

        // Describes the form's current selection: the assignment it's on and the one after it.
        function renderAssignmentChip(skippedPast = 0) {
            const opt = matchSelect.value ? matchSelect.selectedOptions[0] : null;
            const team = currentScope === "team" && teamSelect.value ? Number(teamSelect.value) : null;
            Obsidianscout.renderNextAssignmentChip(getSelectorRow(), {
                type: "QUALITATIVE",
                selection: {
                    matchKey: matchSelect.value || null,
                    matchNumber: opt && opt.dataset.matchNumber ? Number(opt.dataset.matchNumber) : null,
                    teamNumber: team,
                    alliance: currentScope === "team" ? null : currentScope
                },
                matches,
                skippedPast,
                onChange: () => Obsidianscout.openSelectPicker(matchSelect),
                onGoTo: async (a) => { await applyAssignment(a); renderAssignmentChip(); },
                onToggle: () => renderAssignmentChip()
            });
        }

        async function applyAssignment(a) {
            let matchKey = a.matchKey || "";
            if (!matches.some(m => m.matchKey === matchKey) && a.matchNumber != null) {
                const found = matches.find(m => Number(m.matchNumber) === Number(a.matchNumber) && (!a.compLevel || String(m.compLevel).toLowerCase() === String(a.compLevel).toLowerCase()));
                matchKey = found ? found.matchKey : "";
            }
            const color = a.targetTeamNumber == null ? String(a.allianceColor || a.targetAlliance || "both").toLowerCase() : "team";
            if (color !== currentScope) {
                const scopeBtn = document.querySelector(`.scope-btn[data-scope="${color}"]`);
                if (scopeBtn) scopeBtn.click();
            }
            if (currentScope === "team") {
                const team = a.targetTeamNumber != null ? String(a.targetTeamNumber) : "";
                if (matchKey) {
                    matchSelect.value = matchKey;
                    updateTeamOptions(teamSelect, teams, matchKey, matches, team || teamSelect.value);
                }
                if (team) teamSelect.value = team;
                lastSelectedTeam = teamSelect.value;
                lastSelectedMatch = matchSelect.value;
                await handleSelectionChange();
            } else {
                if (matchKey) {
                    updateMatchOptions(matchSelect, matches, eventTz, null, matchKey);
                    matchSelect.value = matchKey;
                }
                lastSelectedMatch = matchSelect.value;
                await refreshAllianceState();
            }
            try {
                const params = new URLSearchParams();
                if (matchKey) params.set("matchKey", matchKey);
                if (a.targetTeamNumber != null) params.set("targetTeamNumber", String(a.targetTeamNumber));
                else params.set("scope", currentScope);
                history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
            } catch (_) { /* ignore */ }
        }

        async function advanceAfterSave(selection) {
            try {
                Obsidianscout.markAssignmentLocallyDone("QUALITATIVE", selection);
                const next = Obsidianscout.getNextAssignment({
                    type: "QUALITATIVE",
                    afterMatchKey: selection.matchKey,
                    afterMatchNumber: selection.matchNumber,
                    matches
                });
                if (next && next.assignment && Obsidianscout.isAutoAdvanceEnabled()) {
                    await applyAssignment(next.assignment);
                    renderAssignmentChip(next ? next.skippedPast : 0);
                } else {
                    renderAssignmentChip();
                }
            } catch (e) {
                console.warn("Failed to advance to the next assignment:", e);
            }
        }

        function refreshLocalOnlyChip() {
            const show = currentScope === "team";
            Obsidianscout.updateLocalOnlyChip(getSelectorRow(), "qual-scouting", {
                eventKey,
                teamNumber: show ? (teamSelect.value || null) : "__none__",
                matchKey: matchSelect.value || null
            });
            renderAssignmentChip();
        }
        window.addEventListener("obsidianscout:pending-entries-changed", refreshLocalOnlyChip);

        try {
            await Obsidianscout.initAssignmentAdvance(eventKey);
            const urlParams = new URLSearchParams(window.location.search);
            const hasUrlSelection = ["match", "matchKey", "matchNumber", "team", "targetTeamNumber", "scope", "targetAlliance"].some(k => urlParams.has(k));
            const next = Obsidianscout.getNextAssignment({ type: "QUALITATIVE", matches });
            if (next && next.assignment && Obsidianscout.isAutoAdvanceEnabled() && !hasUrlSelection && !matchSelect.value) {
                await applyAssignment(next.assignment);
                renderAssignmentChip(next ? next.skippedPast : 0);
            } else {
                renderAssignmentChip();
            }
        } catch (e) {
            console.warn("Failed to load assignments for auto-advance:", e);
        }

        if (clearButton) {
            clearButton.addEventListener("click", () => {
                Obsidianscout.clearFormWithUndo({
                    fields,
                    root: fieldContainer,
                    context: () => `${currentScope}|${teamSelect.value}|${matchSelect.value}`,
                    clear: () => {
                        if (currentScope === "team") {
                            if (typeof Obsidianscout.clearDraft === 'function') {
                                Obsidianscout.clearDraft("qual-scout");
                            }
                            clearFormFields(fields, fieldContainer);
                        } else {
                            currentAllianceTeams.forEach(t => {
                                const teamCard = fieldContainer.querySelector(`[data-team-number='${t.teamNumber}']`);
                                if (teamCard) clearFormFields(fields, teamCard);
                            });
                        }
                    }
                });
            });
        }

        // Pre-submit review used by Save, Save on device, Export JSON and Generate QR.
        // Team scope reviews one entry; alliance scope gets one section per team.
        async function reviewQualTeamEntry(payload, action) {
            if (!Obsidianscout.isReviewBeforeSubmitEnabled()) return true;
            const selectedMatch = matchSelect.selectedOptions[0];
            return Obsidianscout.showSubmitReview({
                title: t('review.qual_title', 'Review Qualitative Entry'),
                chips: [
                    { label: t('review.team', 'Team'), value: payload.targetTeamNumber },
                    { label: t('review.match', 'Match'), value: selectedMatch ? selectedMatch.textContent.trim() : payload.matchKey }
                ],
                sections: Obsidianscout.buildReviewSections(config.fields, payload),
                action
            });
        }

        async function reviewQualAllianceEntries(entries, action) {
            if (!Obsidianscout.isReviewBeforeSubmitEnabled()) return true;
            const allianceMatch = matchSelect.selectedOptions[0];
            const teamLabel = t('review.team', 'Team');
            return Obsidianscout.showSubmitReview({
                title: t('review.qual_title', 'Review Qualitative Entry'),
                chips: [
                    { label: t('review.teams', 'Teams'), value: entries.map(e => e.targetTeamNumber).join(", ") },
                    { label: t('review.match', 'Match'), value: allianceMatch ? allianceMatch.textContent.trim() : matchSelect.value }
                ],
                sections: entries.map(entry => ({
                    title: `${teamLabel} ${entry.targetTeamNumber}`,
                    rows: Obsidianscout.buildReviewSections(config.fields, entry).flatMap(s => s.rows)
                })),
                action
            });
        }

        const exportJsonBtn = document.getElementById("scout-export-json");
        if (exportJsonBtn) {
            exportJsonBtn.addEventListener("click", async () => {
                if (currentScope === "team") {
                    if (!teamSelect.value || !matchSelect.value) {
                        Obsidianscout.showToast("Select both a team and a match", "error");
                        return;
                    }
                    const payload = buildPayload(config.fields, form);
                    if (!payload) return;
                    payload.eventKey = eventKey;
                    payload.targetTeamNumber = Number(teamSelect.value);
                    payload.matchKey = matchSelect.value;
                    const selectedMatch = matchSelect.selectedOptions[0];
                    const matchNumberRaw = selectedMatch ? selectedMatch.dataset.matchNumber : "";
                    payload.matchNumber = matchNumberRaw ? Number(matchNumberRaw) : null;
                    payload.type = "qual-scout";
                    if (!(await reviewQualTeamEntry(payload, "json"))) return;

                    const filename = `qual_${eventKey || 'event'}_team${payload.targetTeamNumber}_match${payload.matchNumber || 'unknown'}.json`;
                    Obsidianscout.downloadJson(payload, filename);
                    if (typeof Obsidianscout.clearDraft === 'function') {
                        Obsidianscout.clearDraft("qual-scout");
                    }
                    Obsidianscout.recordDeviceHistory({
                        action: "json_export",
                        formType: "qual-scouting",
                        eventKey: payload.eventKey,
                        teamNumber: payload.targetTeamNumber,
                        matchKey: payload.matchKey,
                        matchNumber: payload.matchNumber,
                        scoutName: me ? me.username : null,
                        payload,
                        serverSynced: false
                    });
                } else {
                    if (!matchSelect.value || !currentAllianceTeams.length) {
                        Obsidianscout.showToast("Select a match to export alliance qualitative data", "error");
                        return;
                    }
                    const entriesList = collectAllianceEntries();
                    if (!entriesList || !entriesList.length) return;
                    if (!(await reviewQualAllianceEntries(entriesList, "json"))) return;
                    const selectedMatch = matches.find(m => m.matchKey === matchSelect.value);
                    const matchNumberRaw = selectedMatch ? selectedMatch.matchNumber : "";
                    const matchNum = matchNumberRaw ? Number(matchNumberRaw) : null;
                    const allianceExport = {
                        type: "qual-alliance",
                        scope: currentScope,
                        matchKey: matchSelect.value,
                        matchNumber: matchNum,
                        eventKey: eventKey,
                        entries: entriesList
                    };
                    const filename = `qual_${eventKey || 'event'}_${currentScope}_alliance_match${matchNum || 'unknown'}.json`;
                    Obsidianscout.downloadJson(allianceExport, filename);

                    entriesList.forEach(entry => {
                        Obsidianscout.recordDeviceHistory({
                            action: "json_export",
                            formType: "qual-scouting",
                            eventKey: entry.eventKey,
                            teamNumber: entry.targetTeamNumber,
                            matchKey: entry.matchKey,
                            matchNumber: entry.matchNumber,
                            scoutName: me ? me.username : null,
                            payload: entry,
                            serverSynced: false
                        });
                    });
                }
            });
        }

        const genQrBtn = document.getElementById("scout-gen-qr");
        if (genQrBtn) {
            genQrBtn.addEventListener("click", async () => {
                if (currentScope === "team") {
                    if (!teamSelect.value || !matchSelect.value) {
                        Obsidianscout.showToast("Select both a team and a match", "error");
                        return;
                    }
                    const payload = buildPayload(config.fields, form);
                    if (!payload) return;
                    payload.eventKey = eventKey;
                    payload.targetTeamNumber = Number(teamSelect.value);
                    payload.matchKey = matchSelect.value;
                    const selectedMatch = matchSelect.selectedOptions[0];
                    const matchNumberRaw = selectedMatch ? selectedMatch.dataset.matchNumber : "";
                    payload.matchNumber = matchNumberRaw ? Number(matchNumberRaw) : null;
                    payload.type = "qual-scout";
                    if (!(await reviewQualTeamEntry(payload, "qr"))) return;

                    if (typeof Obsidianscout.clearDraft === 'function') {
                        Obsidianscout.clearDraft("qual-scout");
                    }

                    Obsidianscout.showQrModal(payload, "Qualitative Scouting", payload.targetTeamNumber, payload.matchKey);
                    Obsidianscout.recordDeviceHistory({
                        action: "qr_generated",
                        formType: "qual-scouting",
                        eventKey: payload.eventKey,
                        teamNumber: payload.targetTeamNumber,
                        matchKey: payload.matchKey,
                        matchNumber: payload.matchNumber,
                        scoutName: me ? me.username : null,
                        payload,
                        serverSynced: false
                    });
                } else {
                    if (!matchSelect.value || !currentAllianceTeams.length) {
                        Obsidianscout.showToast("Select a match to generate alliance QR", "error");
                        return;
                    }
                    const entriesList = collectAllianceEntries();
                    if (!entriesList || !entriesList.length) return;
                    if (!(await reviewQualAllianceEntries(entriesList, "qr"))) return;
                    const selectedMatch = matches.find(m => m.matchKey === matchSelect.value);
                    const matchNumberRaw = selectedMatch ? selectedMatch.matchNumber : "";
                    const matchNum = matchNumberRaw ? Number(matchNumberRaw) : null;
                    const allianceQrPayload = {
                        type: "qual-alliance",
                        scope: currentScope,
                        matchKey: matchSelect.value,
                        matchNumber: matchNum,
                        eventKey: eventKey,
                        entries: entriesList
                    };
                    const scopeTitle = currentScope === "both" ? "Both Alliances" : `${currentScope.toUpperCase()} Alliance`;
                    const allTeamNums = currentAllianceTeams.map(t => t.teamNumber).join(", ");
                    Obsidianscout.showQrModal(allianceQrPayload, `Qual Alliance (${scopeTitle})`, allTeamNums, matchSelect.value);

                    entriesList.forEach(entry => {
                        Obsidianscout.recordDeviceHistory({
                            action: "qr_generated",
                            formType: "qual-scouting",
                            eventKey: entry.eventKey,
                            teamNumber: entry.targetTeamNumber,
                            matchKey: entry.matchKey,
                            matchNumber: entry.matchNumber,
                            scoutName: me ? me.username : null,
                            payload: entry,
                            serverSynced: false
                        });
                    });
                }
            });
        }

        // responses[i] is the server's saved entry for payloads[i] when known; ids[i] the own entry it replaced.
        function rememberSavedEntries(payloads, responses = [], ids = []) {
            payloads.forEach((payload, i) => {
                const response = responses[i];
                const replacedId = ids[i] || null;
                // The server answers with the saved entry itself (older builds wrapped it in `entry`).
                const newEntry = (response && response.id) ? response : (response && response.entry) ? response.entry : {
                    id: replacedId,
                    eventKey: payload.eventKey,
                    targetTeamNumber: payload.targetTeamNumber,
                    matchKey: payload.matchKey,
                    matchNumber: payload.matchNumber,
                    data: payload,
                    scoutName: me ? me.username : null,
                    username: me ? me.username : null,
                    submittedByUserId: me ? me.userId : null,
                    updatedAt: new Date().toISOString()
                };
                // Replace only this scout's own copy; a teammate's entry for the same match stays as it is.
                const replaceId = replacedId || newEntry.id;
                const existingIdx = replaceId ? entryCache.findIndex(e => e.id === replaceId) : -1;
                if (existingIdx >= 0) {
                    entryCache[existingIdx] = newEntry;
                } else {
                    entryCache.push(newEntry);
                }
            });
            Obsidianscout.safeSetItem("cache:/api/qual-scouting", JSON.stringify(entryCache));
        }

        // One save path for both buttons and both scopes: "auto" tries the server and keeps the entries on this
        // device when it can't take them right now; "local" (Save on device, upload later) skips the
        // first attempt and lets the background upload send it.
        async function saveQualEntries(mode) {
            const itemExtras = { ownerTeamNumber: me.teamNumber, pending: true };
            const scoutName = me ? me.username : null;

            if (currentScope === "team") {
                if (!teamSelect.value || !matchSelect.value) {
                    Obsidianscout.showToast("Select both a team and a match", "error");
                    return;
                }

                const payload = buildPayload(config.fields, form);
                if (!payload) return;

                payload.eventKey = eventKey;
                payload.targetTeamNumber = teamSelect.value ? Number(teamSelect.value) : null;
                payload.matchKey = matchSelect.value || null;
                const selectedMatch = matchSelect.value ? matchSelect.selectedOptions[0] : null;
                const matchNumberRaw = selectedMatch ? selectedMatch.dataset.matchNumber : "";
                payload.matchNumber = matchNumberRaw ? Number(matchNumberRaw) : null;

                if (!(await reviewQualTeamEntry(payload, mode))) return;

                const result = await Obsidianscout.saveScoutingEntry({
                    kind: "qual-scouting", entry: payload, mode, itemExtras, scoutName, entryId: loadedEntryId
                });
                if (result.where === "server" && me.guest) {
                    // Guests have no saved entry to go back to: clear the form for the next robot.
                    Obsidianscout.clearDraft("qual-scout");
                    clearFormFields(fields, form);
                    await handleSelectionChange();
                } else if (result.where === "server") {
                    rememberSavedEntries([payload], [result.response], [loadedEntryId]);
                    if (result.response && result.response.id) loadedEntryId = result.response.id;
                    Obsidianscout.clearDraft("qual-scout");
                    window.dispatchEvent(new CustomEvent("obsidianscout:qualitative-entries-changed"));
                    await advanceAfterSave(teamSelection(payload));
                } else if (result.where === "local") {
                    Obsidianscout.clearDraft("qual-scout");
                    window.dispatchEvent(new CustomEvent("obsidianscout:qualitative-entries-changed"));
                    clearFormFields(fields, form);
                    handleSelectionChange().then(() => advanceAfterSave(teamSelection(payload)));
                }
                return;
            }

            // Alliance scope: every team on the alliance in one save.
            if (!matchSelect.value || !currentAllianceTeams.length) {
                Obsidianscout.showToast("Select a match to save alliance data", "error");
                return;
            }
            const entriesToSave = collectAllianceEntries();
            if (!entriesToSave || !entriesToSave.length) return;

            if (!(await reviewQualAllianceEntries(entriesToSave, mode))) return;

            // Teams this scout already has an entry for are updated one by one (the batch endpoint only adds).
            const cardIds = entriesToSave.map((entry) => {
                const card = fieldContainer.querySelector(`[data-team-number='${entry.targetTeamNumber}']`);
                return (card && card.dataset.entryId) || null;
            });
            if (cardIds.some(Boolean)) {
                const results = [];
                for (let i = 0; i < entriesToSave.length; i++) {
                    results.push(await Obsidianscout.saveScoutingEntry({
                        kind: "qual-scouting", entry: entriesToSave[i], mode, itemExtras, scoutName,
                        entryId: cardIds[i], quiet: true
                    }));
                }
                const saved = results.filter((r) => r.where === "server" || r.where === "local");
                const onServer = results.map((r, i) => r.where === "server" ? i : -1).filter((i) => i >= 0);
                rememberSavedEntries(onServer.map((i) => entriesToSave[i]), onServer.map((i) => results[i].response), onServer.map((i) => cardIds[i]));
                onServer.forEach((i) => {
                    const id = results[i].response && results[i].response.id;
                    const card = fieldContainer.querySelector(`[data-team-number='${entriesToSave[i].targetTeamNumber}']`);
                    if (id && card) card.dataset.entryId = id;
                });
                if (saved.length === results.length) {
                    const allServer = onServer.length === results.length;
                    Obsidianscout.showToast(allServer ? `Saved ${results.length} entries` : `Saved ${results.length} entries (some on this device only)`, "success");
                    Obsidianscout.clearDraft("qual-scout");
                    window.dispatchEvent(new CustomEvent("obsidianscout:qualitative-entries-changed"));
                    await advanceAfterSave(allianceSelection());
                } else {
                    const failed = results.find((r) => r.where !== "server" && r.where !== "local");
                    Obsidianscout.showToast(`Saved ${saved.length} of ${results.length} entries${failed && failed.error && failed.error.message ? `: ${failed.error.message}` : ""}`, "error");
                }
                return;
            }

            const result = await Obsidianscout.saveScoutingEntries({
                kind: "qual-scouting",
                entries: entriesToSave,
                mode,
                itemExtras,
                scoutName,
                endpoint: "/api/qual-scouting/batch",
                body: (items) => ({ entries: items.map(item => item.data) })
            });
            if (result.where === "server" && !me.guest) {
                const responses = Array.isArray(result.response) ? result.response : [];
                rememberSavedEntries(entriesToSave, responses);
                responses.forEach((saved) => {
                    const card = saved && saved.id ? fieldContainer.querySelector(`[data-team-number='${saved.targetTeamNumber}']`) : null;
                    if (card) card.dataset.entryId = saved.id;
                });
            }
            if (result.where === "server" || result.where === "local") {
                Obsidianscout.clearDraft("qual-scout");
                window.dispatchEvent(new CustomEvent("obsidianscout:qualitative-entries-changed"));
                await advanceAfterSave(allianceSelection());
            }
        }

        const saveOfflineButton = document.getElementById("scout-save-offline-btn");
        if (saveOfflineButton) {
            saveOfflineButton.addEventListener("click", async () => {
                Obsidianscout.setButtonLoading(saveOfflineButton, true);
                try {
                    await saveQualEntries("local");
                } finally {
                    Obsidianscout.setButtonLoading(saveOfflineButton, false);
                }
            });
        }

        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            Obsidianscout.setButtonLoading(submitButton, true, t('scout.saving', 'Saving entry...'));
            try {
                await saveQualEntries("auto");
            } finally {
                Obsidianscout.setButtonLoading(submitButton, false);
            }
        });

        async function loadSelection() {
            const teamValue = teamSelect.value;
            const matchValue = matchSelect.value;
            const ready = Boolean(teamValue && matchValue);
            setFormEnabled(form, formBlocked, ready);
            refreshLocalOnlyChip();
            syncPrediction();

            clearFormFields(fields, form);
            loadedEntryId = null;

            if (!ready) {
                return;
            }

            const teamNumber = Number(teamValue);
            const entry = findOwnEntry(entryCache, eventKey, teamNumber, matchValue, me);
            if (entry) {
                loadedEntryId = entry.id || null;
                applyEntryToForm(entry, fields, form);
            }
        }

        // Drafts compare against what the form shows once a selection is loaded (its saved entry or a blank form),
        // so only the scout's own changes count as unsaved work.
        async function handleSelectionChange(...args) {
            const result = await loadSelection(...args);
            if (typeof Obsidianscout.resetDraftBaseline === "function") Obsidianscout.resetDraftBaseline("qual-scout");
            return result;
        }
    } catch (error) {
        console.error("Failed to load qual scout page:", error);
        Obsidianscout.showRetryButton(mainContentWrapper, "Failed to load qualitative scouting form: " + error.message, () => loadQualScoutPageData(me));
    }
}

async function loadTeamsAndMatches(eventKey, teamSelect, matchSelect, timezone) {
    const teams = eventKey ? await Obsidianscout.request(`/api/teams?eventKey=${eventKey}`) : [];
    const matches = eventKey ? await Obsidianscout.request(`/api/matches?eventKey=${eventKey}`) : [];

    updateTeamOptions(teamSelect, teams, matchSelect ? matchSelect.value : "", matches, teamSelect.value);
    updateMatchOptions(matchSelect, matches, timezone, teamSelect.value, matchSelect ? matchSelect.value : "");

    return { teams, matches };
}

function getMatchTeamNumbers(match) {
    if (!match) return new Set();
    const result = new Set();
    const allTeamKeys = [...(match.redTeams || []), ...(match.blueTeams || [])];
    allTeamKeys.forEach(key => {
        if (key === null || key === undefined) return;
        String(key).split('/').forEach(part => {
            const clean = part.replace(/^(frc|ftc)/i, '').trim();
            const num = parseInt(clean, 10);
            if (!isNaN(num)) {
                result.add(num);
            }
        });
    });
    return result;
}

function updateTeamOptions(teamSelect, teams, selectedMatchKey, matches, currentSelectedTeam) {
    const prevSelected = currentSelectedTeam !== undefined ? currentSelectedTeam : teamSelect.value;
    teamSelect.innerHTML = "";

    const teamPlaceholder = document.createElement("option");
    teamPlaceholder.value = "";
    teamPlaceholder.textContent = (window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t('scout.select_team', 'Select team') : 'Select team';
    teamSelect.appendChild(teamPlaceholder);

    const selectedMatch = selectedMatchKey ? (matches || []).find(m => m.matchKey === selectedMatchKey) : null;
    let filteredTeams = [...(teams || [])];

    if (selectedMatch) {
        const matchTeamNums = getMatchTeamNumbers(selectedMatch);
        filteredTeams = (teams || []).filter(team => matchTeamNums.has(Number(team.teamNumber)));
        const foundNums = new Set(filteredTeams.map(t => Number(t.teamNumber)));
        matchTeamNums.forEach(num => {
            if (!foundNums.has(num)) {
                filteredTeams.push({
                    teamNumber: num,
                    teamKey: `${(window.Obsidianscout && Obsidianscout.getProgramPrefix) ? Obsidianscout.getProgramPrefix() : 'frc'}${num}`,
                    nickname: ""
                });
            }
        });
        filteredTeams.sort((a, b) => Number(a.teamNumber) - Number(b.teamNumber));
    }

    filteredTeams.forEach((team) => {
        const option = document.createElement("option");
        option.value = team.teamNumber;
        const displayNum = (window.Obsidianscout && Obsidianscout.formatTeam) ? Obsidianscout.formatTeam(team.teamKey, team.teamNumber) : team.teamNumber;
        option.textContent = `${displayNum} ${team.nickname || team.name || ""}`.trim();
        teamSelect.appendChild(option);
    });

    if (prevSelected && Array.from(teamSelect.options).some(opt => String(opt.value) === String(prevSelected))) {
        teamSelect.value = String(prevSelected);
    } else {
        teamSelect.value = "";
    }
}

function updateMatchOptions(matchSelect, matches, timezone, selectedTeam, currentSelectedMatch) {
    const prevSelected = currentSelectedMatch !== undefined ? currentSelectedMatch : matchSelect.value;
    matchSelect.innerHTML = "";
    const matchPlaceholder = document.createElement("option");
    matchPlaceholder.value = "";
    matchPlaceholder.textContent = (window.Obsidianscout && Obsidianscout.t) ? Obsidianscout.t('scout.select_match', 'Select match') : 'Select match';
    matchSelect.appendChild(matchPlaceholder);

    const teamNumber = selectedTeam ? Number(selectedTeam) : null;
    const teamKey = teamNumber ? `${(window.Obsidianscout && Obsidianscout.getProgramPrefix) ? Obsidianscout.getProgramPrefix() : 'frc'}${teamNumber}` : null;
    let filtered = matches || [];
    if (teamKey) {
        const anyMatchHasTeams = (matches || []).some(m => (m.redTeams && m.redTeams.length > 0) || (m.blueTeams && m.blueTeams.length > 0));
        const byTeam = (matches || []).filter((match) =>
            matchHasTeam(match.redTeams, teamKey) || matchHasTeam(match.blueTeams, teamKey)
        );
        if (byTeam.length || anyMatchHasTeams) {
            filtered = byTeam;
        }
    }

    filtered.forEach((match) => {
        const option = document.createElement("option");
        option.value = match.matchKey;
        option.dataset.matchNumber = match.matchNumber || "";
        const displayEpoch = match.predictedTime || match.scheduledTime;
        const timeLabel = Obsidianscout.formatTimestamp(displayEpoch, timezone);
        const matchLabel = match.label || `${match.compLevel.toUpperCase()} ${match.matchNumber || ""}`;
        const redTeams = formatTeamList(match.redTeams);
        const blueTeams = formatTeamList(match.blueTeams);
        const teamsLabel = redTeams || blueTeams ? ` | R: ${redTeams} | B: ${blueTeams}` : "";
        const fullLabel = `${matchLabel} ${timeLabel}${teamsLabel}`.trim();
        option.textContent = truncateLabel(fullLabel, 110);
        option.title = fullLabel;
        matchSelect.appendChild(option);
    });

    if (prevSelected && Array.from(matchSelect.options).some(opt => opt.value === prevSelected)) {
        matchSelect.value = prevSelected;
    } else {
        matchSelect.value = "";
    }
}

function truncateLabel(text, maxLength) {
    if (!text || text.length <= maxLength) {
        return text;
    }
    return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
}

function formatTeamList(teamKeys) {
    if (!teamKeys || !teamKeys.length) {
        return "";
    }
    return teamKeys
        .map((key) => Obsidianscout.formatTeam(key))
        .join(", ");
}

function matchHasTeam(teams, teamKey) {
    if (!teams || !teamKey) return false;
    const cleanTeam = String(teamKey).replace(/^(frc|ftc)/i, "");
    return teams.some(key => {
        const cleanKey = String(key).replace(/^(frc|ftc)/i, "");
        if (cleanKey === cleanTeam) return true;
        const parts = String(key).split('/');
        return parts.some(part => {
            return part.replace(/^(frc|ftc)/i, "") === cleanTeam;
        });
    });
}

function buildField(field) {
    if (field.type === "section") {
        const sectionWrapper = document.createElement("div");
        sectionWrapper.className = "form-section";
        const h3 = document.createElement("h3");
        h3.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : (field.label || "");
        sectionWrapper.appendChild(h3);
        return sectionWrapper;
    }

    if (field.type === "checkbox" || field.type === "toggle" || field.type === "boolean") {
        const wrapper = document.createElement("div");
        wrapper.className = "field checkbox-field";

        const input = document.createElement("input");
        input.type = "checkbox";
        input.id = `field-${field.id}`;
        input.name = field.id;
        if (field.required) {
            input.required = true;
        }

        const label = document.createElement("label");
        label.htmlFor = `field-${field.id}`;
        label.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : (field.label || "");

        wrapper.appendChild(input);
        wrapper.appendChild(label);
        return wrapper;
    }

    const wrapper = document.createElement("div");
    wrapper.className = "field";

    const label = document.createElement("label");
    label.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label;
    label.htmlFor = `field-${field.id}`;

    let input;
    let actualInput = null;
    switch (field.type) {
        case "number":
            input = document.createElement("input");
            input.type = "number";
            applyNumberBounds(input, field);
            break;
        case "counter":
            ({ wrapper: input, input: actualInput } = buildCounter(field));
            break;
        case "rating":
            ({ wrapper: input, input: actualInput } = buildRating(field));
            break;
        case "timer":
            if (window.ObsidianTimerField && typeof window.ObsidianTimerField.build === "function") {
                ({ wrapper: input, input: actualInput } = window.ObsidianTimerField.build(field));
            } else {
                input = document.createElement("input");
                input.type = "number";
                applyNumberBounds(input, field);
            }
            break;
        case "slider":
        case "range": {
            const rangeWrap = document.createElement("div");
            rangeWrap.style.cssText = "display:flex;align-items:center;gap:10px;";
            const rangeInput = document.createElement("input");
            rangeInput.type = "range";
            const minR = Number(field.min ?? 0);
            const maxR = Number(field.max ?? 10);
            rangeInput.min = String(minR);
            rangeInput.max = String(maxR > minR ? maxR : minR + 1);
            rangeInput.step = String((field.step && Number(field.step) > 0) ? Number(field.step) : 1);
            rangeInput.value = String(minR);
            const valBadge = document.createElement("span");
            valBadge.textContent = rangeInput.value;
            rangeInput.addEventListener("input", () => { valBadge.textContent = rangeInput.value; });
            rangeWrap.appendChild(rangeInput);
            rangeWrap.appendChild(valBadge);
            input = rangeWrap;
            actualInput = rangeInput;
            break;
        }
        case "radio": {
            const radioWrap = document.createElement("div");
            radioWrap.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;";
            const hidden = document.createElement("input");
            hidden.type = "hidden";
            const radios = [];
            (field.options || []).forEach((option, idx) => {
                const val = typeof option === "string" ? option : (option.value ?? "");
                const lbl = typeof option === "string" ? option : ((window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(option.label) : option.label);
                const rLabel = document.createElement("label");
                rLabel.style.cssText = "display:inline-flex;align-items:center;gap:4px;cursor:pointer;";
                const r = document.createElement("input");
                r.type = "radio";
                r.name = `__radio_${field.id}_${Math.random().toString(36).slice(2, 7)}`;
                r.value = val;
                r.addEventListener("change", () => {
                    if (r.checked) {
                        hidden.value = val;
                        hidden.dispatchEvent(new Event("input", { bubbles: true }));
                        hidden.dispatchEvent(new Event("change", { bubbles: true }));
                    }
                });
                radios.push(r);
                rLabel.appendChild(r);
                rLabel.appendChild(document.createTextNode(lbl || val));
                radioWrap.appendChild(rLabel);
                if (idx === 0 && !field.required) {
                    hidden.value = val;
                    r.checked = true;
                }
            });
            hidden.addEventListener("input", () => {
                radios.forEach(r => { r.checked = (r.value === hidden.value); });
            });
            radioWrap.appendChild(hidden);
            input = radioWrap;
            actualInput = hidden;
            break;
        }
        case "multiselect": {
            const msWrap = document.createElement("div");
            msWrap.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;";
            const hidden = document.createElement("input");
            hidden.type = "hidden";
            hidden.value = "[]";
            const cbs = [];
            const syncHidden = () => {
                hidden.value = JSON.stringify(cbs.filter(c => c.checked).map(c => c.value));
                hidden.dispatchEvent(new Event("input", { bubbles: true }));
                hidden.dispatchEvent(new Event("change", { bubbles: true }));
            };
            (field.options || []).forEach((option) => {
                const val = typeof option === "string" ? option : (option.value ?? "");
                const lbl = typeof option === "string" ? option : ((window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(option.label) : option.label);
                const cLabel = document.createElement("label");
                cLabel.style.cssText = "display:inline-flex;align-items:center;gap:4px;cursor:pointer;";
                const cb = document.createElement("input");
                cb.type = "checkbox";
                cb.value = val;
                cb.addEventListener("change", syncHidden);
                cbs.push(cb);
                cLabel.appendChild(cb);
                cLabel.appendChild(document.createTextNode(lbl || val));
                msWrap.appendChild(cLabel);
            });
            hidden.addEventListener("input", () => {
                let selected = [];
                try { selected = JSON.parse(hidden.value || "[]"); } catch (_) { selected = []; }
                if (!Array.isArray(selected)) selected = [];
                cbs.forEach(c => { c.checked = selected.includes(c.value); });
            });
            msWrap.appendChild(hidden);
            input = msWrap;
            actualInput = hidden;
            break;
        }
        case "select":
            input = document.createElement("select");
            const options = field.options || [];
            options.forEach((option) => {
                const optionNode = document.createElement("option");
                if (typeof option === "string") {
                    optionNode.value = option;
                    optionNode.textContent = option;
                } else {
                    optionNode.value = option.value;
                    optionNode.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(option.label) : option.label;
                }
                input.appendChild(optionNode);
            });
            break;
        case "text":
        case "static_text":
        case "label":
        case "info": {
            const staticDisplay = document.createElement("div");
            staticDisplay.className = `static-text-display${field.guestBlocked ? " guest-blocked" : ""}`;
            staticDisplay.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : (field.label || "");
            if (field.placeholder) {
                const sub = document.createElement("div");
                sub.className = "static-text-sub";
                sub.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.placeholder) : field.placeholder;
                staticDisplay.appendChild(sub);
            }
            wrapper.appendChild(staticDisplay);
            return wrapper;
        }
        case "image":
        case "image_upload":
        case "photo":
            ({ wrapper: input, input: actualInput } = buildImageUpload(field));
            break;
        case "textarea":
        case "notes":
            input = document.createElement("textarea");
            break;
        default:
            input = document.createElement("input");
            input.type = "text";
            break;
    }

    const target = actualInput || input;
    if (target instanceof HTMLElement) {
        target.id = `field-${field.id}`;
        target.name = field.id;
        if (field.required) {
            target.required = true;
        }
    }

    wrapper.appendChild(label);
    wrapper.appendChild(input);
    return wrapper;
}

function injectSections(fields) {
    return (fields || []);
}

function getFieldPhase(field) {
    if (!field) {
        return "teleop";
    }
    if (field.phase) {
        const p = String(field.phase).toLowerCase().trim();
        if (p === "postmatch" || p === "post-match" || p === "post match" || p === "post") return "postmatch";
        if (p === "general" || p === "") return "teleop";
        return p;
    }
    const id = String(field.id || "").toLowerCase();
    if (id.startsWith("auto")) return "auto";
    if (id.startsWith("teleop")) return "teleop";
    if (id.startsWith("endgame")) return "endgame";
    if (id.startsWith("post")) return "postmatch";
    return "teleop";
}

function buildCounter(field) {
    const wrapper = document.createElement("div");
    wrapper.className = "counter";

    const rawStep = Number(field.step);
    const step = (Number.isFinite(rawStep) && rawStep > 0) ? rawStep : 1;
    const doubleStep = field.doubleStep !== undefined ? field.doubleStep : field.double_step;
    const hasDoubleStep = doubleStep !== undefined && doubleStep !== null && Number(doubleStep) > 0;
    const dStep = hasDoubleStep ? Number(doubleStep) : null;

    const input = document.createElement("input");
    input.type = "number";
    input.value = field.min || 0;
    applyNumberBounds(input, field);

    if (hasDoubleStep) {
        const minusDouble = document.createElement("button");
        minusDouble.type = "button";
        minusDouble.className = "btn-counter-double btn-counter-minus-double";
        minusDouble.textContent = `-${dStep}`;
        minusDouble.addEventListener("click", () => {
            const min = field.min || 0;
            input.value = String(Math.max(Number(input.value || 0) - dStep, min));
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });

        const minus = document.createElement("button");
        minus.type = "button";
        minus.className = "btn-counter-single btn-counter-minus";
        minus.textContent = `-${step}`;
        minus.addEventListener("click", () => {
            const min = field.min || 0;
            input.value = String(Math.max(Number(input.value || 0) - step, min));
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });

        const plus = document.createElement("button");
        plus.type = "button";
        plus.className = "btn-counter-single btn-counter-plus";
        plus.textContent = `+${step}`;
        plus.addEventListener("click", () => {
            const max = field.max ?? Number.POSITIVE_INFINITY;
            input.value = String(Math.min(Number(input.value || 0) + step, max));
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });

        const plusDouble = document.createElement("button");
        plusDouble.type = "button";
        plusDouble.className = "btn-counter-double btn-counter-plus-double";
        plusDouble.textContent = `+${dStep}`;
        plusDouble.addEventListener("click", () => {
            const max = field.max ?? Number.POSITIVE_INFINITY;
            input.value = String(Math.min(Number(input.value || 0) + dStep, max));
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });

        wrapper.appendChild(minusDouble);
        wrapper.appendChild(minus);
        wrapper.appendChild(input);
        wrapper.appendChild(plus);
        wrapper.appendChild(plusDouble);
    } else {
        const minus = document.createElement("button");
        minus.type = "button";
        minus.textContent = "-";
        minus.addEventListener("click", () => {
            const min = field.min || 0;
            input.value = String(Math.max(Number(input.value || 0) - step, min));
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });

        const plus = document.createElement("button");
        plus.type = "button";
        plus.textContent = "+";
        plus.addEventListener("click", () => {
            const max = field.max ?? Number.POSITIVE_INFINITY;
            input.value = String(Math.min(Number(input.value || 0) + step, max));
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });

        wrapper.appendChild(minus);
        wrapper.appendChild(input);
        wrapper.appendChild(plus);
    }

    return { wrapper, input };
}

function buildRating(field) {
    const wrapper = document.createElement("div");
    wrapper.className = "rating-stars-container";

    const input = document.createElement("input");
    input.type = "hidden";
    const minVal = Number(field.min !== undefined && field.min !== null ? field.min : 1);
    const maxVal = Number(field.max !== undefined && field.max !== null ? field.max : 5);
    input.min = minVal;
    input.max = maxVal;
    input.value = String(minVal);

    const starsGroup = document.createElement("div");
    starsGroup.className = "rating-stars-group";

    const starElements = [];
    const count = Math.min(Math.max(1, maxVal - minVal + 1), 20);

    function updateStars(val) {
        input.value = String(val);
        starElements.forEach((btn, idx) => {
            const starNum = minVal + idx;
            if (starNum <= val) {
                btn.classList.add("selected");
                btn.textContent = "★";
            } else {
                btn.classList.remove("selected");
                btn.textContent = "☆";
            }
        });
    }

    for (let i = 0; i < count; i++) {
        const starNum = minVal + i;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "rating-star-btn";
        btn.dataset.value = String(starNum);
        btn.textContent = (starNum <= minVal) ? "★" : "☆";
        if (starNum <= minVal) {
            btn.classList.add("selected");
        }
        btn.addEventListener("click", (e) => {
            e.preventDefault();
            updateStars(starNum);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.dispatchEvent(new Event("change", { bubbles: true }));
        });
        starsGroup.appendChild(btn);
        starElements.push(btn);
    }

    input.addEventListener("input", () => {
        const val = Number(input.value) || minVal;
        updateStars(val);
    });

    wrapper.appendChild(input);
    wrapper.appendChild(starsGroup);
    return { wrapper, input };
}

function buildImageUpload(field) {
    const wrapper = document.createElement("div");
    wrapper.className = "image-upload-field-container";
    wrapper.style.cssText = "display:flex;flex-direction:column;gap:10px;padding:12px;background:rgba(255,255,255,0.03);border:1px dashed rgba(255,255,255,0.18);border-radius:var(--radius);";

    const hiddenInput = document.createElement("input");
    hiddenInput.type = "hidden";
    hiddenInput.name = field.id;
    hiddenInput.id = `field-${field.id}`;
    if (field.required) hiddenInput.required = true;

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "image/*";
    fileInput.style.display = "none";

    const emptyState = document.createElement("div");
    emptyState.className = "image-empty-state";
    emptyState.style.cssText = "display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:16px 8px;text-align:center;";

    const emptyPrompt = document.createElement("div");
    emptyPrompt.style.cssText = "color:#94a3b8;font-size:0.85rem;";
    emptyPrompt.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.placeholder) : (field.placeholder || "Take a live photo or upload an image of the robot:");

    const btnRow = document.createElement("div");
    btnRow.style.cssText = "display:flex;flex-wrap:wrap;gap:8px;justify-content:center;";

    const btnCamera = document.createElement("button");
    btnCamera.type = "button";
    btnCamera.className = "btn";
    btnCamera.style.cssText = "background:linear-gradient(135deg,#0284c7,#0369a1);color:#fff;border:none;padding:8px 16px;border-radius:var(--radius);font-weight:600;font-size:0.85rem;display:flex;align-items:center;gap:6px;cursor:pointer;";
    btnCamera.innerHTML = `<span>Take Photo</span>`;

    const btnBrowse = document.createElement("button");
    btnBrowse.type = "button";
    btnBrowse.className = "btn";
    btnBrowse.style.cssText = "background:var(--surface-2);color:var(--ink);border:1px solid var(--border);padding:8px 14px;border-radius:var(--radius);font-weight:600;font-size:0.85rem;display:flex;align-items:center;gap:6px;cursor:pointer;";
    btnBrowse.innerHTML = `<span>Choose Image</span>`;

    btnRow.appendChild(btnCamera);
    btnRow.appendChild(btnBrowse);
    emptyState.appendChild(emptyPrompt);
    emptyState.appendChild(btnRow);

    const previewState = document.createElement("div");
    previewState.className = "image-preview-state";
    previewState.style.cssText = "display:none;flex-direction:column;align-items:center;gap:10px;";

    const imgPreview = document.createElement("img");
    imgPreview.style.cssText = "max-width:100%;max-height:240px;border-radius:var(--radius);border:1px solid rgba(255,255,255,0.12);object-fit:contain;cursor:pointer;";
    imgPreview.title = "Click to inspect full image";

    const badgeRow = document.createElement("div");
    badgeRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;width:100%;font-size:0.8rem;color:#94a3b8;";

    const sizeBadge = document.createElement("span");
    sizeBadge.className = "img-meta-badge";
    sizeBadge.style.cssText = "background:rgba(56,189,248,0.15);color:#38bdf8;padding:2px 8px;border-radius:var(--radius-sm);font-weight:600;";

    const actionButtons = document.createElement("div");
    actionButtons.style.cssText = "display:flex;gap:8px;";

    const btnRetake = document.createElement("button");
    btnRetake.type = "button";
    btnRetake.className = "btn btn-sm";
    btnRetake.style.cssText = "background:var(--surface-2);color:var(--ink);border:1px solid var(--border);padding:4px 10px;border-radius:var(--radius-sm);font-size:0.8rem;cursor:pointer;";
    btnRetake.textContent = "Change / Retake";

    const btnRemove = document.createElement("button");
    btnRemove.type = "button";
    btnRemove.className = "btn btn-sm";
    btnRemove.style.cssText = "background:rgba(239,68,68,0.15);color:#f87171;border:1px solid rgba(239,68,68,0.3);padding:4px 10px;border-radius:var(--radius-sm);font-size:0.8rem;cursor:pointer;";
    btnRemove.textContent = "Remove";

    actionButtons.appendChild(btnRetake);
    actionButtons.appendChild(btnRemove);
    badgeRow.appendChild(sizeBadge);
    badgeRow.appendChild(actionButtons);

    previewState.appendChild(imgPreview);
    previewState.appendChild(badgeRow);

    wrapper.appendChild(hiddenInput);
    wrapper.appendChild(fileInput);
    wrapper.appendChild(emptyState);
    wrapper.appendChild(previewState);

    function updatePreview(dataUrl, infoText = "") {
        if (dataUrl) {
            hiddenInput.value = dataUrl;
            imgPreview.src = dataUrl;
            sizeBadge.textContent = infoText || "Cleaned & Compressed";
            emptyState.style.display = "none";
            previewState.style.display = "flex";
        } else {
            hiddenInput.value = "";
            imgPreview.src = "";
            fileInput.value = "";
            emptyState.style.display = "flex";
            previewState.style.display = "none";
        }
    }

    wrapper.updateImage = updatePreview;

    btnCamera.addEventListener("click", () => {
        Obsidianscout.openInlineCameraModal({
            onCapture: (result) => {
                updatePreview(result.dataUrl, `${result.width}x${result.height} (${result.formattedSize})`);
                hiddenInput.dispatchEvent(new Event("change", { bubbles: true }));
            }
        });
    });

    btnBrowse.addEventListener("click", () => fileInput.click());
    btnRetake.addEventListener("click", () => {
        btnCamera.click();
    });
    btnRemove.addEventListener("click", () => {
        updatePreview(null);
        hiddenInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    fileInput.addEventListener("change", async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
            const result = await Obsidianscout.processImageUpload(file);
            updatePreview(result.dataUrl, `${result.width}x${result.height} (${result.formattedSize})`);
            hiddenInput.dispatchEvent(new Event("change", { bubbles: true }));
        } catch (err) {
            Obsidianscout.showToast(err.message || "Failed to process image", "error");
        }
    });

    imgPreview.addEventListener("click", () => {
        if (hiddenInput.value) {
            Obsidianscout.showImageModal(hiddenInput.value, field.label || "Robot Photo");
        }
    });

    return { wrapper, input: hiddenInput };
}

function applyNumberBounds(input, field) {
    if (field.min !== null && field.min !== undefined) {
        input.min = field.min;
    }
    if (field.max !== null && field.max !== undefined) {
        input.max = field.max;
    }
    if (field.step !== null && field.step !== undefined) {
        input.step = field.step;
    }
}

function buildPayload(fields, form) {
    // Marks every missing or out-of-range field at once and jumps to the first.
    const payload = Obsidianscout.collectValidatedPayload(fields, form, {
        readValue: readFieldValue,
        getPhase: getFieldPhase,
        switchTab: typeof switchTab === "function" ? switchTab : null,
        localize: (label) => (typeof Obsidianscout.localize === 'function' ? Obsidianscout.localize(label) : label)
    });
    if (!payload) return null;

    // Role collection payload
    const roleContainer = form.querySelector(".robot-role-collection-container") || form.querySelector("#robot-role-collection-container");
    if (roleContainer) {
        const checked = [];
        roleContainer.querySelectorAll(".robot-role-checkbox:checked").forEach(cb => {
            checked.push(cb.value);
        });
        payload.robotRoles = checked;
    }

    return payload;
}

function readFieldValue(field, input) {
    if (field.type === "checkbox" || field.type === "toggle" || field.type === "boolean") {
        return input.checked;
    }
    if (field.type === "multiselect") {
        try {
            const parsed = JSON.parse(input.value || "[]");
            return Array.isArray(parsed) ? parsed : [];
        } catch (_) {
            return [];
        }
    }
    if (field.type === "number" || field.type === "counter" || field.type === "rating" || field.type === "timer" || field.type === "slider" || field.type === "range") {
        return input.value === "" ? null : Number(input.value);
    }
    return input.value.trim();
}

async function loadEntryCache() {
    try {
        const entries = await Obsidianscout.request("/api/qual-scouting");
        return Array.isArray(entries) ? entries : [];
    } catch (error) {
        return [];
    }
}

// Only the scout's own entry is loaded into the form: a teammate's answers for the same match would otherwise be
// pre-filled and saved again as a near-copy.
function findOwnEntry(entries, eventKey, teamNumber, matchKey, me) {
    return entries.find((entry) =>
        entry.eventKey === eventKey && entry.targetTeamNumber === teamNumber && entry.matchKey === matchKey &&
        isOwnEntry(entry, me)
    );
}

function isOwnEntry(entry, me) {
    if (!entry || !me) return false;
    if (entry.submittedByUserId) return entry.submittedByUserId === me.userId;
    // Entries cached before the server sent submittedByUserId only carry the username.
    return Boolean(entry.username) && entry.username === me.username;
}

function applyEntryToForm(entry, fields, form) {
    if (!entry || !entry.data) {
        return;
    }
    fields.forEach((field) => {
        if (field.type === "section") {
            return;
        }
        const input = form.querySelector(`[name='${field.id}']`);
        if (!input) {
            return;
        }
        const value = entry.data[field.id];
        if (value === undefined || value === null) {
            return;
        }
        if (field.type === "image" || field.type === "image_upload" || field.type === "photo") {
            const container = input.closest(".image-upload-field-container");
            if (container && typeof container.updateImage === "function") {
                container.updateImage(value);
            }
            return;
        }
        if (field.type === "checkbox" || field.type === "toggle" || field.type === "boolean") {
            input.checked = Boolean(value);
            return;
        }
        if (field.type === "multiselect") {
            input.value = JSON.stringify(Array.isArray(value) ? value : []);
            input.dispatchEvent(new Event("input", { bubbles: true }));
            return;
        }
        input.value = value;
        if (field.type === "rating" || field.type === "timer" || field.type === "slider" || field.type === "range" || field.type === "radio") {
            input.dispatchEvent(new Event("input", { bubbles: true }));
        }
    });

    const roleContainer = form.querySelector(".robot-role-collection-container") || form.querySelector("#robot-role-collection-container");
    if (roleContainer) {
        roleContainer.querySelectorAll(".robot-role-checkbox").forEach(cb => {
            cb.checked = false;
            cb.dispatchEvent(new Event("change"));
        });
        const roles = entry.data.robotRoles || [];
        roles.forEach(role => {
            const cb = roleContainer.querySelector(`.robot-role-checkbox[value='${role}']`);
            if (cb) {
                cb.checked = true;
                cb.dispatchEvent(new Event("change"));
            }
        });
    }
}

function clearFormFields(fields, form) {
    fields.forEach((field) => {
        if (field.type === "section") {
            return;
        }
        const input = form.querySelector(`[name='${field.id}']`);
        if (!input) {
            return;
        }
        if (field.type === "image" || field.type === "image_upload" || field.type === "photo") {
            const container = input.closest(".image-upload-field-container");
            if (container && typeof container.updateImage === "function") {
                container.updateImage(null);
            }
            return;
        }
        if (field.type === "checkbox" || field.type === "toggle" || field.type === "boolean") {
            input.checked = false;
            return;
        }
        if (field.type === "multiselect") {
            input.value = "[]";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            return;
        }
        if (field.type === "counter" || field.type === "slider" || field.type === "range") {
            input.value = field.min !== undefined && field.min !== null ? field.min : 0;
        } else if (field.type === "rating") {
            input.value = (field.min !== undefined && field.min !== null) ? String(field.min) : "1";
        } else if (field.type === "radio") {
            const firstOpt = (field.options || [])[0];
            input.value = firstOpt && !field.required ? (typeof firstOpt === "string" ? firstOpt : (firstOpt.value ?? "")) : "";
        } else {
            input.value = "";
        }
        if (field.type === "rating" || field.type === "timer" || field.type === "slider" || field.type === "range" || field.type === "radio") {
            input.dispatchEvent(new Event("input", { bubbles: true }));
        }
    });

    const roleContainer = form.querySelector(".robot-role-collection-container") || form.querySelector("#robot-role-collection-container");
    if (roleContainer) {
        roleContainer.querySelectorAll(".robot-role-checkbox").forEach(cb => {
            cb.checked = false;
            cb.dispatchEvent(new Event("change"));
        });
    }
}

function buildRobotRoleCollectionField() {
    const wrapper = document.createElement("div");
    wrapper.id = "robot-role-collection-container";
    wrapper.className = "form-section mt-18 robot-role-collection-container";

    const title = document.createElement("h3");
    title.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t('qual_scout.robot_roles', 'Robot Roles') : 'Robot Roles';
    wrapper.appendChild(title);

    const rolesContainer = document.createElement("div");
    rolesContainer.className = "row wrap gap-8 mt-12";

    const roles = [
        { name: "Cycling", val: "Cycling" },
        { name: "Stealing", val: "Stealing" },
        { name: "Scoring", val: "Scoring" },
        { name: "Feeding", val: "Feeding" },
        { name: "Defending", val: "Defending" },
        { name: "N/C", val: "N/C" }
    ];

    roles.forEach(r => {
        const label = document.createElement("label");
        label.className = "checkbox-btn";
        label.style.display = "inline-flex";
        label.style.alignItems = "center";
        label.style.gap = "6px";
        label.style.padding = "8px 16px";
        label.style.borderRadius = "var(--radius)";
        label.style.border = "1px solid var(--border)";
        label.style.cursor = "pointer";
        label.style.userSelect = "none";
        label.style.fontSize = "13px";
        label.style.fontWeight = "600";
        label.style.background = "var(--surface-3)";

        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = r.val;
        input.className = "robot-role-checkbox hidden";
        input.style.display = "none";

        const text = document.createElement("span");
        text.textContent = (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(`qual_scout.role.${r.val.toLowerCase().replace('/', '')}`, r.name) : r.name;

        label.appendChild(input);
        label.appendChild(text);

        const updateStyle = () => {
            if (input.checked) {
                label.style.background = "var(--primary)";
                label.style.color = "var(--on-primary)";
                label.style.borderColor = "var(--primary)";
            } else {
                label.style.background = "var(--surface-3)";
                label.style.color = "var(--text)";
                label.style.borderColor = "var(--border)";
            }
        };

        input.addEventListener("change", updateStyle);
        rolesContainer.appendChild(label);
    });

    wrapper.appendChild(rolesContainer);
    return wrapper;
}

function setFormEnabled(form, notice, enabled) {
    if (notice) {
        notice.classList.toggle("hidden", enabled);
    }
    const fieldContainer = document.getElementById("form-fields");
    if (fieldContainer) {
        fieldContainer.classList.toggle("hidden", !enabled);
    }
    const actionsRow = form.querySelector(".row.gap-12") || form.querySelector(".form-actions");
    if (actionsRow) {
        actionsRow.classList.toggle("hidden", !enabled);
    }
    const inputs = form.querySelectorAll("input, select, textarea, button");
    inputs.forEach((input) => {
        input.disabled = !enabled;
    });
}