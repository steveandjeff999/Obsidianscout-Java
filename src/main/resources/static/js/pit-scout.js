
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
        mainContentWrapper.id = "pit-scout-wrapper";
        siblings.forEach(child => mainContentWrapper.appendChild(child));
        mainContent.appendChild(mainContentWrapper);
        originalMainContentHTML = mainContentWrapper.innerHTML;
        await loadPitScoutPageData(me);
    }
});

async function loadPitScoutPageData(me) {
    if (!mainContentWrapper) return;
    Obsidianscout.showLoadingSpinner(mainContentWrapper, "Loading pit scouting form...");

    try {
        const settingsResponse = await Obsidianscout.request("/api/settings");
        const settings = settingsResponse.settings;
        const eventKey = Obsidianscout.resolveEventKey(settings);
        
        const config = await Obsidianscout.request("/api/pit-config");

        // Restore original HTML
        mainContentWrapper.innerHTML = originalMainContentHTML;
        if (Obsidianscout.translateRebuiltPage) Obsidianscout.translateRebuiltPage();

        // Re-query elements
        const form = document.getElementById("pit-scouting-form");
        if (form) {
            form.noValidate = true;
        }
        const fieldContainer = document.getElementById("form-fields");
        const submitButton = document.getElementById("pit-submit");
        const clearButton = document.getElementById("pit-clear");
        const teamSelect = document.getElementById("team-select");
        const timezoneBadge = document.getElementById("timezone-badge");
        const eventBadge = document.getElementById("event-badge");
        const formBlocked = document.getElementById("form-blocked");

        eventBadge.textContent = eventKey || "Not set";
        const eventTz = await Obsidianscout.getEventTimezone(eventKey);
        if (timezoneBadge) {
            timezoneBadge.textContent = eventTz;
        }

        await loadTeams(eventKey, teamSelect);
        let entryCache = await loadEntryCache();
        // Id of the scout's own saved entry shown in the form; saving then updates it instead of adding another.
        let loadedEntryId = null;

        const reserved = new Set(["eventKey", "targetTeamNumber"]);
        const fields = config.fields || [];
        fields
            .filter((field) => !reserved.has(field.id))
            .forEach((field) => {
                const node = buildField(field);
                if (node) {
                    fieldContainer.appendChild(node);
                }
            });

        teamSelect.addEventListener("change", handleSelectionChange);

        if (clearButton) {
            clearButton.addEventListener("click", () => {
                Obsidianscout.clearFormWithUndo({
                    fields,
                    root: form,
                    clear: () => clearFormFields(fields, form),
                    context: () => teamSelect.value
                });
            });
        }

        // Pre-submit review used by Save, Save on device, Export JSON and Generate QR.
        async function reviewPitEntry(payload, action) {
            if (!Obsidianscout.isReviewBeforeSubmitEnabled()) return true;
            return Obsidianscout.showSubmitReview({
                title: t('review.pit_title', 'Review Pit Entry'),
                chips: [{ label: t('review.team', 'Team'), value: payload.targetTeamNumber }],
                sections: Obsidianscout.buildReviewSections(config.fields, payload),
                action
            });
        }

        const exportJsonBtn = document.getElementById("pit-export-json");
        if (exportJsonBtn) {
            exportJsonBtn.addEventListener("click", async () => {
                if (!teamSelect.value) {
                    Obsidianscout.showToast("Select a team", "error");
                    return;
                }
                const payload = buildPayload(config.fields, form);
                if (!payload) return;
                payload.eventKey = eventKey;
                payload.targetTeamNumber = Number(teamSelect.value);
                payload.type = "pit-scout";
                if (!(await reviewPitEntry(payload, "json"))) return;

                const filename = `pit_${eventKey || 'event'}_team${payload.targetTeamNumber}.json`;
                Obsidianscout.downloadJson(payload, filename);
                if (typeof Obsidianscout.clearDraft === 'function') {
                    Obsidianscout.clearDraft("pit-scout");
                }
                Obsidianscout.recordDeviceHistory({
                    action: "json_export",
                    formType: "pit-scouting",
                    eventKey: payload.eventKey,
                    teamNumber: payload.targetTeamNumber,
                    matchKey: null,
                    matchNumber: null,
                    scoutName: me ? me.username : null,
                    payload,
                    serverSynced: false
                });
            });
        }

        const genQrBtn = document.getElementById("pit-gen-qr");
        if (genQrBtn) {
            genQrBtn.addEventListener("click", async () => {
                if (!teamSelect.value) {
                    Obsidianscout.showToast("Select a team", "error");
                    return;
                }
                const payload = buildPayload(config.fields, form);
                if (!payload) return;
                payload.eventKey = eventKey;
                payload.targetTeamNumber = Number(teamSelect.value);
                payload.type = "pit-scout";
                if (!(await reviewPitEntry(payload, "qr"))) return;

                if (typeof Obsidianscout.clearDraft === 'function') {
                    Obsidianscout.clearDraft("pit-scout");
                }

                Obsidianscout.showQrModal(payload, "Pit Scouting", payload.targetTeamNumber, null);
                Obsidianscout.recordDeviceHistory({
                    action: "qr_generated",
                    formType: "pit-scouting",
                    eventKey: payload.eventKey,
                    teamNumber: payload.targetTeamNumber,
                    matchKey: null,
                    matchNumber: null,
                    scoutName: me ? me.username : null,
                    payload,
                    serverSynced: false
                });
            });
        }

        await handleSelectionChange();

        function collectCurrentFormData() {
            const data = {};
            if (teamSelect && teamSelect.value) data._targetTeamNumber = teamSelect.value;
            if (config && config.fields) {
                config.fields.forEach(f => {
                    const el = form.elements[f.id];
                    if (!el) return;
                    if (el.type === "checkbox") {
                        data[f.id] = el.checked;
                    } else if (el.type === "radio") {
                        const checked = form.querySelector(`input[name="${f.id}"]:checked`);
                        if (checked) data[f.id] = checked.value;
                    } else if (el.value !== undefined && el.value !== "") {
                        data[f.id] = el.value;
                    }
                });
            }
            return data;
        }

        function applyDraftData(draft) {
            if (!draft) return;
            if (draft._targetTeamNumber && teamSelect) {
                teamSelect.value = draft._targetTeamNumber;
            }

            const ready = Boolean(teamSelect && teamSelect.value);
            setFormEnabled(form, formBlocked, ready);
            const teamLost = draft._targetTeamNumber && (!teamSelect || String(teamSelect.value) !== String(draft._targetTeamNumber));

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
            if (teamLost) {
                return { warning: `Draft restored, but team ${draft._targetTeamNumber} isn't in this event's team list. Pick the team before saving.` };
            }
            return null;
        }

        if (typeof Obsidianscout.startDraftAutosave === 'function') {
            Obsidianscout.startDraftAutosave("pit-scout", form, collectCurrentFormData, 15000);
            Obsidianscout.offerDraftRestore("pit-scout", applyDraftData);
        }

        // Support URL query params pre-filling from assignments (e.g. ?team=254)
        try {
            const urlParams = new URLSearchParams(window.location.search);
            const urlTeam = urlParams.get("team") || urlParams.get("targetTeamNumber");
            if (urlTeam) {
                teamSelect.value = urlTeam;
                await handleSelectionChange();
            }
        } catch (e) {
            console.warn("Failed to apply URL parameters to pit scouting form:", e);
        }

        // Assignments: pre-select the scout's next pit team and keep advancing after each save.
        function getSelectorRow() {
            return teamSelect.closest(".split") || teamSelect.closest(".field") || teamSelect.parentNode;
        }

        // Describes the form's current selection: the assignment it's on and the one after it.
        function renderAssignmentChip(skippedPast = 0) {
            Obsidianscout.renderNextAssignmentChip(getSelectorRow(), {
                type: "PIT",
                selection: { teamNumber: teamSelect.value ? Number(teamSelect.value) : null },
                skippedPast,
                onChange: () => Obsidianscout.openSelectPicker(teamSelect),
                onGoTo: async (a) => { await applyAssignment(a); renderAssignmentChip(); },
                onToggle: () => renderAssignmentChip()
            });
        }

        async function applyAssignment(a) {
            if (a.targetTeamNumber == null) return;
            teamSelect.value = String(a.targetTeamNumber);
            await handleSelectionChange();
            try {
                history.replaceState(null, "", `${window.location.pathname}?targetTeamNumber=${encodeURIComponent(a.targetTeamNumber)}`);
            } catch (_) { /* ignore */ }
        }

        async function advanceAfterSave(payload) {
            try {
                Obsidianscout.markAssignmentLocallyDone("PIT", { teamNumber: payload.targetTeamNumber });
                const next = Obsidianscout.getNextAssignment({ type: "PIT", afterTeam: payload.targetTeamNumber });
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
            Obsidianscout.updateLocalOnlyChip(getSelectorRow(), "pit-scouting", {
                eventKey,
                teamNumber: teamSelect.value || null
            });
            renderAssignmentChip();
        }
        window.addEventListener("obsidianscout:pending-entries-changed", refreshLocalOnlyChip);

        try {
            await Obsidianscout.initAssignmentAdvance(eventKey);
            const urlParams = new URLSearchParams(window.location.search);
            const hasUrlSelection = urlParams.has("team") || urlParams.has("targetTeamNumber");
            const next = Obsidianscout.getNextAssignment({ type: "PIT" });
            if (next && next.assignment && Obsidianscout.isAutoAdvanceEnabled() && !hasUrlSelection && !teamSelect.value) {
                await applyAssignment(next.assignment);
                renderAssignmentChip(next ? next.skippedPast : 0);
            } else {
                renderAssignmentChip();
            }
        } catch (e) {
            console.warn("Failed to load assignments for auto-advance:", e);
        }

        // One save path for both buttons: "auto" tries the server and keeps the entry on this device when it can't
        // take it right now; "local" (Save on device, upload later) skips the
        // first attempt and lets the background upload send it.
        async function savePitEntry(mode) {
            if (!teamSelect.value) {
                Obsidianscout.showToast("Select a team", "error");
                return;
            }

            const payload = buildPayload(config.fields, form);
            if (!payload) return;

            payload.eventKey = eventKey;
            payload.targetTeamNumber = Number(teamSelect.value);

            if (!(await reviewPitEntry(payload, mode))) return;

            const result = await Obsidianscout.saveScoutingEntry({
                kind: "pit-scouting",
                entry: payload,
                mode,
                scoutName: me ? me.username : null,
                entryId: loadedEntryId
            });

            if (result.where === "server" && me.guest) {
                // Guests have no saved entry to go back to: clear the form for the next robot.
                Obsidianscout.clearDraft("pit-scout");
                clearFormFields(fields, form);
                await handleSelectionChange();
            } else if (result.where === "server") {
                const response = result.response;
                // The server answers with the saved entry itself (older builds wrapped it in `entry`).
                const newEntry = (response && response.id) ? response : (response && response.entry) ? response.entry : {
                    id: loadedEntryId,
                    eventKey: payload.eventKey,
                    targetTeamNumber: payload.targetTeamNumber,
                    data: payload,
                    scoutName: me ? me.username : null,
                    username: me ? me.username : null,
                    submittedByUserId: me ? me.userId : null,
                    updatedAt: new Date().toISOString()
                };
                // Replace only this scout's own copy; a teammate's entry for the same team stays as it is.
                const replaceId = loadedEntryId || newEntry.id;
                const existingIdx = replaceId ? entryCache.findIndex(e => e.id === replaceId) : -1;
                if (existingIdx >= 0) {
                    entryCache[existingIdx] = newEntry;
                } else {
                    entryCache.push(newEntry);
                }
                Obsidianscout.safeSetItem("cache:/api/pit-scouting", JSON.stringify(entryCache));
                loadedEntryId = newEntry.id || loadedEntryId;
                Obsidianscout.clearDraft("pit-scout");
                await advanceAfterSave(payload);
            } else if (result.where === "local") {
                Obsidianscout.clearDraft("pit-scout");
                clearFormFields(fields, form);
                handleSelectionChange().then(() => advanceAfterSave(payload));
            }
            // "rejected" / "not-saved": the answers stay in the form and the receipt says why.
        }

        const saveOfflineButton = document.getElementById("pit-save-offline");
        if (saveOfflineButton) {
            saveOfflineButton.addEventListener("click", async () => {
                Obsidianscout.setButtonLoading(saveOfflineButton, true);
                try {
                    await savePitEntry("local");
                } finally {
                    Obsidianscout.setButtonLoading(saveOfflineButton, false);
                }
            });
        }

        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            Obsidianscout.setButtonLoading(submitButton, true, t('scout.saving', 'Saving entry...'));
            try {
                await savePitEntry("auto");
            } finally {
                Obsidianscout.setButtonLoading(submitButton, false);
            }
        });

        async function loadSelection() {
            const teamValue = teamSelect.value;
            const ready = Boolean(teamValue);
            refreshLocalOnlyChip();
            setFormEnabled(form, formBlocked, ready);
            clearFormFields(fields, form);
            loadedEntryId = null;

            if (!ready) {
                return;
            }

            const entry = findOwnEntry(entryCache, eventKey, Number(teamValue), me);
            if (entry) {
                loadedEntryId = entry.id || null;
                applyEntryToForm(entry, fields, form);
            }
        }

        // Drafts compare against what the form shows once a selection is loaded (its saved entry or a blank form),
        // so only the scout's own changes count as unsaved work.
        async function handleSelectionChange(...args) {
            const result = await loadSelection(...args);
            if (typeof Obsidianscout.resetDraftBaseline === "function") Obsidianscout.resetDraftBaseline("pit-scout");
            return result;
        }
    } catch (error) {
        console.error("Failed to load pit scout page:", error);
        Obsidianscout.showRetryButton(mainContentWrapper, "Failed to load pit scouting config: " + error.message, () => loadPitScoutPageData(me));
    }
}

async function loadTeams(eventKey, teamSelect) {
    const teams = eventKey ? await Obsidianscout.request(`/api/teams?eventKey=${eventKey}`) : [];

    teamSelect.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = t('pit_scout.select_team', "Select team");
    teamSelect.appendChild(placeholder);

    teams.forEach((team) => {
        const option = document.createElement("option");
        option.value = team.teamNumber;
        const displayNum = Obsidianscout.formatTeam(team.teamKey, team.teamNumber);
        option.textContent = `${displayNum} ${team.nickname || team.name || ""}`.trim();
        teamSelect.appendChild(option);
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
                r.name = `__radio_${field.id}`;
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
            (field.options || []).forEach((option) => {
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
        case "textarea":
        case "notes":
            input = document.createElement("textarea");
            break;
        case "image":
        case "image_upload":
        case "photo":
            ({ wrapper: input, input: actualInput } = buildImageUpload(field));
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
    input.value = field.min ?? 0;
    applyNumberBounds(input, field);

    if (hasDoubleStep) {
        const minusDouble = document.createElement("button");
        minusDouble.type = "button";
        minusDouble.className = "btn-counter-double btn-counter-minus-double";
        minusDouble.textContent = `-${dStep}`;
        minusDouble.addEventListener("click", () => {
            const min = field.min ?? 0;
            input.value = String(Math.max(Number(input.value || 0) - dStep, min));
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });

        const minus = document.createElement("button");
        minus.type = "button";
        minus.className = "btn-counter-single btn-counter-minus";
        minus.textContent = `-${step}`;
        minus.addEventListener("click", () => {
            const min = field.min ?? 0;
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
            const min = field.min ?? 0;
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
    return Obsidianscout.collectValidatedPayload(fields, form, {
        readValue: readFieldValue,
        localize: (label) => (typeof Obsidianscout.localize === 'function' ? Obsidianscout.localize(label) : label)
    });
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
        const entries = await Obsidianscout.request("/api/pit-scouting");
        return Array.isArray(entries) ? entries : [];
    } catch (error) {
        return [];
    }
}

// Only the scout's own entry is loaded into the form: a teammate's answers would otherwise be pre-filled and saved
// again as a near-copy.
function findOwnEntry(entries, eventKey, teamNumber, me) {
    return entries.find((entry) =>
        entry.eventKey === eventKey && entry.targetTeamNumber === teamNumber && isOwnEntry(entry, me)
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
