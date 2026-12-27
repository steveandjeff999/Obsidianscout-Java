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
        mainContentWrapper.id = "scout-wrapper";
        siblings.forEach(child => mainContentWrapper.appendChild(child));
        mainContent.appendChild(mainContentWrapper);
        originalMainContentHTML = mainContentWrapper.innerHTML;
        await loadScoutPageData(me);
    }
});

async function loadScoutPageData(me) {
    if (!mainContentWrapper) return;
    Obsidianscout.showLoadingSpinner(mainContentWrapper, "Loading scouting form...");

    try {
        const settingsResponse = await Obsidianscout.request("/api/settings");
        const settings = settingsResponse.settings;
        const eventKey = Obsidianscout.resolveEventKey(settings);
        
        const config = await Obsidianscout.request("/api/config");
        // No canvas choice of the team's own: use the season's default canvas, if the site admins set one.
        if (config && (config.layout === undefined || config.layout === null)) {
            try {
                const season = await Obsidianscout.request("/api/config/season-canvas");
                if (season && season.layout) config.layout = season.layout;
            } catch (e) { /* offline or unavailable: the classic list it is */ }
        }
        window.activeFormConfig = config;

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
        const pointsPreviewCard = document.getElementById("points-preview");

        const eventTz = await Obsidianscout.getEventTimezone(eventKey);
        if (timezoneBadge) {
            timezoneBadge.textContent = eventTz;
        }
        if (eventBadge) {
            eventBadge.textContent = eventKey || "Not set";
        }

        let entryCache = [];
        // Id of the scout's own saved entry shown in the form; saving then updates it instead of adding another.
        let loadedEntryId = null;
        let matches = [];
        let teams = [];

        const dataBundle = await loadTeamsAndMatches(eventKey, teamSelect, matchSelect, eventTz);
        matches = dataBundle.matches;
        teams = dataBundle.teams;

        entryCache = await loadEntryCache();

        let lastSelectedTeam = teamSelect.value || "";
        let lastSelectedMatch = matchSelect.value || "";

        function populateAllTeamsIfBothSelected() {
            if (teamSelect.value && matchSelect.value) {
                const currentVal = teamSelect.value;
                updateTeamOptions(teamSelect, teams, "", matches, currentVal);
            }
        }

        function populateAllMatchesIfBothSelected() {
            if (teamSelect.value && matchSelect.value) {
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
        });

        const reserved = new Set(["eventKey", "matchKey", "matchNumber", "targetTeamNumber"]);
        const fields = injectSections(config.fields || []);
        const phaseCounts = {};
        
        fields
            .filter((field) => !reserved.has(field.id))
            .forEach((field) => {
                const phase = getFieldPhase(field);
                if (field.type !== "section") {
                    phaseCounts[phase] = (phaseCounts[phase] || 0) + 1;
                }
                const node = buildField(field);
                if (node) {
                    node.dataset.phase = phase;
                    node.dataset.fieldId = field.id;
                    fieldContainer.appendChild(node);
                }
            });

        const tabsRow = document.getElementById("scouting-tabs");
        // Phase tabs belong to the classic list; a canvas form has its own pages instead.
        function refreshPhaseTabs(canvasOn) {
            if (!tabsRow) return;
            Object.keys(phaseCounts).forEach(phase => {
                if (phaseCounts[phase] > 0 && !tabsRow.querySelector(`.tab[data-tab="${CSS.escape(phase)}"]`)) {
                    const btn = document.createElement("button");
                    btn.type = "button";
                    btn.className = "tab";
                    btn.dataset.tab = phase;
                    btn.textContent = phase.charAt(0).toUpperCase() + phase.slice(1);
                    btn.addEventListener("click", () => switchTab(phase));
                    tabsRow.appendChild(btn);
                }
            });
            tabsRow.querySelectorAll(".tab").forEach(tab => {
                const count = phaseCounts[tab.dataset.tab] || 0;
                tab.classList.toggle("hidden", canvasOn || count === 0);
            });
        }
        if (tabsRow) {
            refreshPhaseTabs(false);
            tabsRow.querySelectorAll(".tab").forEach(tab => {
                tab.addEventListener("click", () => {
                    switchTab(tab.dataset.tab);
                });
            });
        }

        // Canvas layout (admin-designed): shown instead of the list when the config asks for it. The classic inputs
        // still exist underneath, so saving, drafts and validation work the same either way.
        const CanvasForm = window.ObsidianCanvasForm;
        const canvasHost = document.getElementById("canvas-form-host");
        const styleToggle = document.getElementById("form-style-toggle");
        const canvasAvailable = Boolean(CanvasForm && canvasHost && CanvasForm.hasCanvas(config));
        const canvasLayout = canvasAvailable ? CanvasForm.normalizeLayout(config.layout) : null;
        const FORM_STYLE_KEY = "obsidian-scout-form-style";
        function prefersClassic() {
            try { return localStorage.getItem(FORM_STYLE_KEY) === "classic"; } catch (e) { return false; }
        }
        function applyFormStyle() {
            const useCanvas = canvasAvailable && !(canvasLayout.allowClassicToggle && prefersClassic());
            if (useCanvas && !CanvasForm.isActive()) {
                CanvasForm.mount(canvasHost, {
                    config,
                    form,
                    fieldContainer,
                    onPageChange: (page) => {
                        if (window.GamepadService && page && page.phase) window.GamepadService.setPhase(page.phase);
                    }
                });
            } else if (!useCanvas && CanvasForm && CanvasForm.isActive()) {
                CanvasForm.active().unmount();
            }
            refreshPhaseTabs(useCanvas);
            if (styleToggle) {
                const canToggle = canvasAvailable && canvasLayout.allowClassicToggle;
                styleToggle.classList.toggle("hidden", !canToggle);
                styleToggle.dataset.canToggle = canToggle ? "1" : "";
                styleToggle.innerHTML = useCanvas
                    ? `<span class="material-symbols-outlined">view_list</span> ${t('scout.classic_view', 'Classic list')}`
                    : `<span class="material-symbols-outlined">dashboard</span> ${t('scout.canvas_view', 'Canvas view')}`;
            }
        }
        applyFormStyle();
        if (styleToggle) {
            styleToggle.addEventListener("click", () => {
                const goClassic = CanvasForm && CanvasForm.isActive();
                try { localStorage.setItem(FORM_STYLE_KEY, goClassic ? "classic" : "canvas"); } catch (e) { /* ignore */ }
                applyFormStyle();
                setFormEnabled(form, formBlocked, pointsPreviewCard, Boolean(teamSelect.value && matchSelect.value));
                updatePointsPreview(fields, form, pointsPreview);
            });
        }
        const firstVisibleTab = tabsRow ? tabsRow.querySelector(".tab:not(.hidden)") : null;
        switchTab(firstVisibleTab ? firstVisibleTab.dataset.tab : "auto");

        if (window.GamepadService) {
            window.GamepadService.setPhase(firstVisibleTab ? firstVisibleTab.dataset.tab : "auto");
            if (config && config.fields && (!window.GamepadService.activeProfile || window.GamepadService.activeProfile.id === 'default_xbox') && !me.guest) {
                const smartProfile = window.GamepadService.autoGenerateForConfig(config);
                window.GamepadService.saveProfile(smartProfile);
            }
            window.GamepadService.renderKeybindBadges(fieldContainer, firstVisibleTab ? firstVisibleTab.dataset.tab : "auto");

            window.GamepadService.onAction((event) => {
                const { binding, value, isRepeat } = event;
                const activeForm = document.getElementById("scouting-form");
                if (!activeForm) return;

                // 1. System Actions
                if (binding.actionType === 'switchTab' && window.ObsidianCanvasForm && ObsidianCanvasForm.isActive()) {
                    const canvas = ObsidianCanvasForm.active();
                    const pages = canvas.layout.pages;
                    const cur = Math.max(0, pages.indexOf(canvas.currentPage()));
                    if (binding.targetValue === 'prev') canvas.showPage(cur > 0 ? cur - 1 : pages.length - 1);
                    else if (binding.targetValue === 'next') canvas.showPage(cur < pages.length - 1 ? cur + 1 : 0);
                    else {
                        const idx = pages.findIndex(p => p.phase === binding.targetValue);
                        if (idx >= 0) canvas.showPage(idx);
                    }
                    return;
                }

                if (binding.actionType === 'switchTab') {
                    const tabs = Array.from(document.querySelectorAll("#scouting-tabs .tab:not(.hidden)"));
                    if (tabs.length === 0) return;
                    const currentActiveIdx = tabs.findIndex(t => t.classList.contains("active"));
                    if (binding.targetValue === 'prev') {
                        const newIdx = currentActiveIdx > 0 ? currentActiveIdx - 1 : tabs.length - 1;
                        switchTab(tabs[newIdx].dataset.tab);
                    } else if (binding.targetValue === 'next') {
                        const newIdx = currentActiveIdx < tabs.length - 1 ? currentActiveIdx + 1 : 0;
                        switchTab(tabs[newIdx].dataset.tab);
                    } else if (binding.targetValue) {
                        switchTab(binding.targetValue);
                    }
                    return;
                }

                if (binding.actionType === 'submit') {
                    // A second Submit press while the review is open confirms it.
                    if (Obsidianscout.confirmOpenSubmitReview()) return;
                    const submitBtn = document.getElementById("scout-submit");
                    if (submitBtn && !submitBtn.disabled) submitBtn.click();
                    return;
                }

                if (binding.actionType === 'barcode') {
                    const genQrBtn = document.getElementById("scout-gen-qr");
                    if (genQrBtn && !genQrBtn.disabled) genQrBtn.click();
                    return;
                }

                if (binding.actionType === 'clearForm') {
                    const clearBtn = document.getElementById("scout-clear");
                    if (clearBtn && !clearBtn.disabled) clearBtn.click();
                    return;
                }

                // 2. Form Field Target Actions
                if (!binding.targetFieldId) return;

                const activeTab = document.querySelector("#scouting-tabs .tab.active");
                const currentPhase = activeTab ? activeTab.dataset.tab : null;
                if (binding.phase && binding.phase !== 'global' && currentPhase && binding.phase !== currentPhase) {
                    return;
                }

                const inputEl = activeForm.querySelector(`[name="${binding.targetFieldId}"]`);
                if (!inputEl) return;

                if (binding.actionType === 'increment' || binding.actionType === 'decrement') {
                    const step = binding.stepValue || 1;
                    const currentVal = Number(inputEl.value) || 0;
                    const minVal = inputEl.min !== '' ? Number(inputEl.min) : 0;
                    const maxVal = inputEl.max !== '' ? Number(inputEl.max) : Number.POSITIVE_INFINITY;
                    const delta = binding.actionType === 'increment' ? step : -step;
                    const newVal = Math.min(maxVal, Math.max(minVal, currentVal + delta));

                    inputEl.value = String(newVal);
                    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
                    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
                    return;
                }

                if (binding.actionType === 'toggle') {
                    if (inputEl.type === 'checkbox') {
                        inputEl.checked = !inputEl.checked;
                        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
                        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
                    }
                    return;
                }

                if (binding.actionType === 'cycleOption') {
                    if (inputEl.tagName === 'SELECT') {
                        const options = Array.from(inputEl.options);
                        if (options.length > 1) {
                            const nextIndex = (inputEl.selectedIndex + 1) % options.length;
                            inputEl.selectedIndex = nextIndex;
                            inputEl.dispatchEvent(new Event('change', { bubbles: true }));
                            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
                        }
                    }
                    return;
                }
            });
        }

        const pointsPreview = {
            auto: document.getElementById("points-auto"),
            teleop: document.getElementById("points-teleop"),
            endgame: document.getElementById("points-endgame"),
            total: document.getElementById("points-total")
        };

        if (pointsPreview.auto && (phaseCounts["auto"] || 0) === 0) {
            pointsPreview.auto.parentElement?.classList.add("hidden");
        }
        if (pointsPreview.teleop && (phaseCounts["teleop"] || 0) === 0) {
            pointsPreview.teleop.parentElement?.classList.add("hidden");
        }
        if (pointsPreview.endgame && (phaseCounts["endgame"] || 0) === 0) {
            pointsPreview.endgame.parentElement?.classList.add("hidden");
        }

        // Field widgets may sit on the canvas instead of in the list, so listen on both.
        const isFormFieldEvent = (e) => Boolean(e.target && e.target.closest && e.target.closest("#form-fields, #canvas-form-host"));
        form.addEventListener("input", (e) => { if (isFormFieldEvent(e)) updatePointsPreview(fields, form, pointsPreview); });
        form.addEventListener("change", (e) => { if (isFormFieldEvent(e)) updatePointsPreview(fields, form, pointsPreview); });
        updatePointsPreview(fields, form, pointsPreview);

        if (clearButton) {
            clearButton.addEventListener("click", () => {
                Obsidianscout.clearFormWithUndo({
                    fields,
                    root: form,
                    clear: () => clearFormFields(fields, form),
                    after: () => updatePointsPreview(fields, form, pointsPreview),
                    context: () => `${teamSelect.value}|${matchSelect.value}`
                });
            });
        }

        // Pre-submit review used by Save, Save on device, Export JSON and Generate QR.
        // Resolves true when the scout confirms (or when review is turned off in settings).
        async function reviewMatchEntry(payload, action) {
            if (!Obsidianscout.isReviewBeforeSubmitEnabled()) return true;
            const selectedMatch = matchSelect.selectedOptions[0];
            const total = pointsPreview && pointsPreview.total ? pointsPreview.total.textContent.trim() : "";
            const chips = [
                { label: t('review.team', 'Team'), value: payload.targetTeamNumber },
                { label: t('review.match', 'Match'), value: selectedMatch ? selectedMatch.textContent.trim() : payload.matchKey }
            ];
            if (total && Number(total) !== 0) {
                chips.push(
                    { label: t('review.auto', 'Auto'), value: pointsPreview.auto ? pointsPreview.auto.textContent.trim() : "0" },
                    { label: t('review.teleop', 'Teleop'), value: pointsPreview.teleop ? pointsPreview.teleop.textContent.trim() : "0" },
                    { label: t('review.endgame', 'Endgame'), value: pointsPreview.endgame ? pointsPreview.endgame.textContent.trim() : "0" },
                    { label: t('review.total_points', 'Total'), value: `${total} pts` }
                );
            }
            return Obsidianscout.showSubmitReview({
                title: t('review.match_title', 'Review Match Entry'),
                chips,
                sections: Obsidianscout.buildReviewSections(config.fields, payload, {
                    groupOf: getFieldPhase,
                    groupTitle: Obsidianscout.reviewPhaseTitle
                }),
                action
            });
        }

        const exportJsonBtn = document.getElementById("scout-export-json");
        if (exportJsonBtn) {
            exportJsonBtn.addEventListener("click", async () => {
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
                payload.type = "scout";
                attachVoiceLog(payload);
                if (!(await reviewMatchEntry(payload, "json"))) return;

                const filename = `scout_${eventKey || 'event'}_team${payload.targetTeamNumber}_match${payload.matchNumber || 'unknown'}.json`;
                Obsidianscout.downloadJson(payload, filename);
                if (typeof Obsidianscout.clearDraft === 'function') {
                    Obsidianscout.clearDraft("match-scout");
                }
                Obsidianscout.recordDeviceHistory({
                    action: "json_export",
                    formType: "match-scouting",
                    eventKey: payload.eventKey,
                    teamNumber: payload.targetTeamNumber,
                    matchKey: payload.matchKey,
                    matchNumber: payload.matchNumber,
                    scoutName: me ? me.username : null,
                    payload,
                    serverSynced: false
                });
            });
        }

        let voiceSession = null;
        const attachVoiceLog = (payload) => {
            const log = voiceSession ? voiceSession.getLog() : [];
            if (log.length) payload.voiceLog = log;
        };
        const voiceBtn = document.getElementById("scout-voice");
        if (voiceBtn && !me.guest && window.VoiceScout && window.VoiceScout.isEnabled()) {
            voiceBtn.classList.remove("hidden");
            voiceSession = window.VoiceScout.mount({
                button: voiceBtn,
                form,
                getFields: () => config.fields,
                getPhases: () => Array.from(document.querySelectorAll("#scouting-tabs .tab")).map((b) => b.dataset.tab),
                onSwitchPhase: (id) => {
                    const known = Array.from(document.querySelectorAll("#scouting-tabs .tab")).map((b) => b.dataset.tab);
                    const hit = known.find((p) => p.toLowerCase() === id);
                    if (!hit) return false;
                    switchTab(hit);
                    return true;
                },
                onStatus: (msg, type) => Obsidianscout.showToast(msg, type)
            });
        }

        const genQrBtn = document.getElementById("scout-gen-qr");
        if (genQrBtn) {
            genQrBtn.addEventListener("click", async () => {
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
                payload.type = "scout";
                attachVoiceLog(payload);
                if (!(await reviewMatchEntry(payload, "qr"))) return;

                if (typeof Obsidianscout.clearDraft === 'function') {
                    Obsidianscout.clearDraft("match-scout");
                }

                Obsidianscout.showQrModal(payload, "Match Scouting", payload.targetTeamNumber, payload.matchKey);
                Obsidianscout.recordDeviceHistory({
                    action: "qr_generated",
                    formType: "match-scouting",
                    eventKey: payload.eventKey,
                    teamNumber: payload.targetTeamNumber,
                    matchKey: payload.matchKey,
                    matchNumber: payload.matchNumber,
                    scoutName: me ? me.username : null,
                    payload,
                    serverSynced: false
                });
            });
        }

        const gamepadSettingsBtn = document.getElementById("scout-gamepad-settings");
        if (gamepadSettingsBtn) {
            gamepadSettingsBtn.addEventListener("click", () => {
                if (window.GamepadSettingsUI && typeof window.GamepadSettingsUI.openModal === "function") {
                    window.GamepadSettingsUI.openModal({ config });
                }
            });
        }

        // Match predictions game: the scout's red / blue call for the selected match (hidden while it's off).
        const predictionHost = document.getElementById("match-prediction-host");
        const predictionPicker = (predictionHost && window.MatchPredictionPicker && !me.guest)
            ? window.MatchPredictionPicker.mount(predictionHost, { eventKey })
            : null;

        await handleSelectionChange();

        function collectCurrentFormData() {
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
            setFormEnabled(form, formBlocked, pointsPreviewCard, ready);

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
                            if (f.type === "rating" || f.type === "timer") {
                                el.dispatchEvent(new Event("input", { bubbles: true }));
                            }
                        }
                    }
                });
                updatePointsPreview(config.fields, form, pointsPreview);
            }
            if (lost.length) {
                return { warning: `Draft restored, but ${lost.join(" and ")} ${lost.length > 1 ? "aren't" : "isn't"} on the schedule any more. Pick the team and match before saving.` };
            }
            return null;
        }

        if (typeof Obsidianscout.startDraftAutosave === 'function') {
            Obsidianscout.startDraftAutosave("match-scout", form, collectCurrentFormData, 15000);
            Obsidianscout.offerDraftRestore("match-scout", applyDraftData);
        }

        // Support URL query params pre-filling from assignments (e.g. ?match=qm1&team=254)
        try {
            const urlParams = new URLSearchParams(window.location.search);
            const urlMatch = urlParams.get("match") || urlParams.get("matchKey");
            const urlMatchNum = urlParams.get("matchNumber");
            const urlTeam = urlParams.get("team") || urlParams.get("targetTeamNumber");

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

                await applySelection(matchedMatchKey, matchedTeamNum);
            }
        } catch (e) {
            console.warn("Failed to apply URL parameters to match scouting form:", e);
        }

        // Assignments: pre-select the scout's next one and keep advancing after each save.
        try {
            await Obsidianscout.initAssignmentAdvance(eventKey);
            const urlParams = new URLSearchParams(window.location.search);
            const hasUrlSelection = ["match", "matchKey", "matchNumber", "team", "targetTeamNumber"].some(k => urlParams.has(k));
            const next = Obsidianscout.getNextAssignment({ type: "MATCH", matches });
            if (next && next.assignment && Obsidianscout.isAutoAdvanceEnabled() && !hasUrlSelection && !teamSelect.value && !matchSelect.value) {
                await applyAssignment(next.assignment);
                renderAssignmentChip(next ? next.skippedPast : 0);
            } else {
                renderAssignmentChip();
            }
        } catch (e) {
            console.warn("Failed to load assignments for auto-advance:", e);
        }

        // Describes the form's current selection: the assignment it's on and the one after it.
        function renderAssignmentChip(skippedPast = 0) {
            const opt = matchSelect.value ? matchSelect.selectedOptions[0] : null;
            Obsidianscout.renderNextAssignmentChip(getSelectorRow(), {
                type: "MATCH",
                selection: {
                    matchKey: matchSelect.value || null,
                    matchNumber: opt && opt.dataset.matchNumber ? Number(opt.dataset.matchNumber) : null,
                    teamNumber: teamSelect.value ? Number(teamSelect.value) : null
                },
                matches,
                skippedPast,
                onChange: () => Obsidianscout.openSelectPicker(matchSelect),
                onGoTo: async (a) => { await applyAssignment(a); renderAssignmentChip(); },
                onToggle: () => renderAssignmentChip()
            });
        }

        async function applySelection(matchKey, teamNum) {
            const team = teamNum != null && teamNum !== "" ? String(teamNum) : "";
            if (matchKey) {
                matchSelect.value = matchKey;
                updateTeamOptions(teamSelect, teams, matchKey, matches, team || teamSelect.value);
            }
            if (team) {
                teamSelect.value = team;
                if (!matchKey) {
                    updateMatchOptions(matchSelect, matches, eventTz, team, matchSelect.value);
                }
            }
            lastSelectedTeam = teamSelect.value;
            lastSelectedMatch = matchSelect.value;
            await handleSelectionChange();
        }

        async function applyAssignment(a) {
            let matchKey = a.matchKey || "";
            if (!matches.some(m => m.matchKey === matchKey) && a.matchNumber != null) {
                const found = matches.find(m => Number(m.matchNumber) === Number(a.matchNumber) && (!a.compLevel || String(m.compLevel).toLowerCase() === String(a.compLevel).toLowerCase()));
                matchKey = found ? found.matchKey : "";
            }
            await applySelection(matchKey, a.targetTeamNumber);
            try {
                const params = new URLSearchParams();
                if (matchKey) params.set("matchKey", matchKey);
                if (a.targetTeamNumber != null) params.set("targetTeamNumber", String(a.targetTeamNumber));
                history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
            } catch (_) { /* ignore */ }
        }

        async function advanceAfterSave(payload) {
            try {
                Obsidianscout.markAssignmentLocallyDone("MATCH", {
                    teamNumber: payload.targetTeamNumber,
                    matchKey: payload.matchKey,
                    matchNumber: payload.matchNumber
                });
                const next = Obsidianscout.getNextAssignment({
                    type: "MATCH",
                    afterMatchKey: payload.matchKey,
                    afterMatchNumber: payload.matchNumber,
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

        function getSelectorRow() {
            return teamSelect.closest(".split") || teamSelect.parentNode;
        }

        function refreshLocalOnlyChip() {
            Obsidianscout.updateLocalOnlyChip(getSelectorRow(), "match-scouting", {
                eventKey,
                teamNumber: teamSelect.value || null,
                matchKey: matchSelect.value || null
            });
            renderAssignmentChip();
        }
        window.addEventListener("obsidianscout:pending-entries-changed", refreshLocalOnlyChip);

        // One save path for both buttons: "auto" tries the server and keeps the entry on this device when it can't
        // take it right now; "local" (Save on device, upload later) skips the
        // first attempt and lets the background upload send it.
        async function saveMatchEntry(mode) {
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
            attachVoiceLog(payload);

            if (!(await reviewMatchEntry(payload, mode))) return;

            const result = await Obsidianscout.saveScoutingEntry({
                kind: "match-scouting",
                entry: payload,
                mode,
                scoutName: me ? me.username : null,
                entryId: loadedEntryId
            });

            if ((result.where === "server" || result.where === "local") && voiceSession) voiceSession.reset();
            if (result.where === "server" && me.guest) {
                // Guests have no saved entry to go back to: clear the form for the next robot.
                Obsidianscout.clearDraft("match-scout");
                clearFormFields(fields, form);
                updatePointsPreview(fields, form, pointsPreview);
                await handleSelectionChange();
            } else if (result.where === "server") {
                const response = result.response;
                // The server answers with the saved entry itself (older builds wrapped it in `entry`).
                const newEntry = (response && response.id) ? response : (response && response.entry) ? response.entry : {
                    id: loadedEntryId,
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
                const replaceId = loadedEntryId || newEntry.id;
                const existingIdx = replaceId ? entryCache.findIndex(e => e.id === replaceId) : -1;
                if (existingIdx >= 0) {
                    entryCache[existingIdx] = newEntry;
                } else {
                    entryCache.push(newEntry);
                }
                Obsidianscout.safeSetItem("cache:/api/scouting", JSON.stringify(entryCache));
                loadedEntryId = newEntry.id || loadedEntryId;
                Obsidianscout.clearDraft("match-scout");
                await advanceAfterSave(payload);
            } else if (result.where === "local") {
                Obsidianscout.clearDraft("match-scout");
                clearFormFields(fields, form);
                updatePointsPreview(fields, form, pointsPreview);
                handleSelectionChange().then(() => advanceAfterSave(payload));
            }
            // "rejected" / "not-saved": the answers stay in the form and the receipt says why.
        }

        const saveOfflineButton = document.getElementById("scout-save-offline");
        if (saveOfflineButton) {
            saveOfflineButton.addEventListener("click", async () => {
                Obsidianscout.setButtonLoading(saveOfflineButton, true);
                try {
                    await saveMatchEntry("local");
                } finally {
                    Obsidianscout.setButtonLoading(saveOfflineButton, false);
                }
            });
        }

        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            Obsidianscout.setButtonLoading(submitButton, true, t('scout.saving', 'Saving entry...'));
            try {
                await saveMatchEntry("auto");
            } finally {
                Obsidianscout.setButtonLoading(submitButton, false);
            }
        });

        async function loadSelection() {
            const teamValue = teamSelect.value;
            const matchValue = matchSelect.value;
            const ready = Boolean(teamValue && matchValue);
            setFormEnabled(form, formBlocked, pointsPreviewCard, ready);
            refreshLocalOnlyChip();
            if (predictionPicker) {
                predictionPicker.setMatch(matchValue ? matches.find(m => m.matchKey === matchValue) : null);
            }

            clearFormFields(fields, form);
            updatePointsPreview(fields, form, pointsPreview);
            loadedEntryId = null;

            if (!ready) {
                return;
            }

            const teamNumber = Number(teamValue);
            const entry = findOwnEntry(entryCache, eventKey, teamNumber, matchValue, me);
            if (entry) {
                loadedEntryId = entry.id || null;
                applyEntryToForm(entry, fields, form);
                updatePointsPreview(fields, form, pointsPreview);
            }
        }

        // Drafts compare against what the form shows once a selection is loaded (its saved entry or a blank form),
        // so only the scout's own changes count as unsaved work.
        async function handleSelectionChange(...args) {
            const result = await loadSelection(...args);
            if (typeof Obsidianscout.resetDraftBaseline === "function") Obsidianscout.resetDraftBaseline("match-scout");
            return result;
        }
    } catch (error) {
        console.error("Failed to load scout page config:", error);
        Obsidianscout.showRetryButton(mainContentWrapper, "Failed to load scouting form config: " + error.message, () => loadScoutPageData(me));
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
        case "timer":
            ({ wrapper: input, input: actualInput } = window.ObsidianTimerField.build(field));
            break;
        case "rating":
            ({ wrapper: input, input: actualInput } = buildRating(field));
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
    const canvas = (window.ObsidianCanvasForm && ObsidianCanvasForm.isActive()) ? ObsidianCanvasForm.active() : null;
    // Marks every missing or out-of-range field at once and jumps to the first.
    const payload = Obsidianscout.collectValidatedPayload(fields, form, {
        readValue: readFieldValue,
        getPhase: getFieldPhase,
        switchTab: canvas ? null : switchTab,
        localize: (label) => (typeof Obsidianscout.localize === 'function' ? Obsidianscout.localize(label) : label)
    });
    if (!payload && canvas) canvas.revealInvalid();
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

function updatePointsPreview(fields, form, preview) {
    if (!preview) {
        return;
    }
    const totals = { auto: 0, teleop: 0, endgame: 0, total: 0 };
    fields.forEach((field) => {
        if (field.type === "section") {
            return;
        }
        const input = form.querySelector(`[name='${field.id}']`);
        if (!input) {
            return;
        }
        const value = readFieldValue(field, input);
        if (value === null || value === "") {
            return;
        }
        const points = fieldPoints(field, value);
        totals.total += points;
        const phase = getFieldPhase(field);
        if (phase === "auto") {
            totals.auto += points;
        } else if (phase === "teleop") {
            totals.teleop += points;
        } else if (phase === "endgame") {
            totals.endgame += points;
        }
    });

    // Programmatic changes (clear, loading a saved entry, restoring a draft) end here; keep canvas buttons in step.
    if (window.ObsidianCanvasForm) ObsidianCanvasForm.refreshAll();

    if (preview.auto) preview.auto.textContent = formatNumber(totals.auto);
    if (preview.teleop) preview.teleop.textContent = formatNumber(totals.teleop);
    if (preview.endgame) preview.endgame.textContent = formatNumber(totals.endgame);
    if (preview.total) preview.total.textContent = formatNumber(totals.total);
}

async function loadEntryCache() {
    try {
        const entries = await Obsidianscout.request("/api/scouting");
        return Array.isArray(entries) ? entries : [];
    } catch (error) {
        return [];
    }
}

// Only the scout's own entry is loaded into the form: a teammate's answers for the same match would otherwise be
// pre-filled and saved again as a near-copy, which hides real disagreements from data validation.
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
            input.value = (field.min !== undefined && field.min !== null) ? String(field.min) : "0";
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

function setFormEnabled(form, notice, pointsCard, enabled) {
    if (notice) {
        notice.classList.toggle("hidden", enabled);
    }
    const tabsRow = document.getElementById("scouting-tabs");
    if (tabsRow) {
        const hasVisibleTabs = Boolean(tabsRow.querySelector(".tab:not(.hidden)"));
        tabsRow.classList.toggle("hidden", !enabled || !hasVisibleTabs);
    }
    const fieldContainer = document.getElementById("form-fields");
    if (fieldContainer) {
        fieldContainer.classList.toggle("hidden", !enabled);
    }
    const canvasHost = document.getElementById("canvas-form-host");
    if (canvasHost) {
        canvasHost.classList.toggle("hidden", !enabled || !(window.ObsidianCanvasForm && ObsidianCanvasForm.isActive()));
    }
    const styleToggle = document.getElementById("form-style-toggle");
    if (styleToggle) {
        styleToggle.classList.toggle("hidden", !enabled || !styleToggle.dataset.canToggle);
    }
    if (pointsCard) {
        pointsCard.classList.toggle("hidden", !enabled);
    }
    const actionsRow = form.querySelector(".row.gap-12") || form.querySelector(".form-actions");
    if (actionsRow) {
        actionsRow.classList.toggle("hidden", !enabled);
    }
    const inputs = form.querySelectorAll("input, select, textarea, button");
    inputs.forEach((input) => {
        if (input.classList.contains("tab")) {
            input.disabled = !enabled;
            return;
        }
        if (input.id === "scout-gamepad-settings") {
            input.disabled = false;
            return;
        }
        if (input.id === "scout-submit" || input.id === "scout-clear") {
            input.disabled = !enabled;
            return;
        }
        input.disabled = !enabled;
    });
    if (enabled) {
        const firstVisibleTab = document.querySelector("#scouting-tabs .tab:not(.hidden)");
        switchTab(firstVisibleTab ? firstVisibleTab.dataset.tab : "auto");
    }
}

function switchTab(activeTab) {
    if (window.ObsidianCanvasForm && ObsidianCanvasForm.isActive()) {
        // Canvas pages replace the phase tabs; fields left in the list below the canvas are all shown.
        const page = ObsidianCanvasForm.active().currentPage();
        if (window.GamepadService) window.GamepadService.setPhase((page && page.phase) || activeTab);
        return;
    }
    const tabs = Array.from(document.querySelectorAll("#scouting-tabs .tab"));
    const visibleTabs = tabs.filter(tab => !tab.classList.contains("hidden"));

    let targetTab = activeTab;
    const targetEl = visibleTabs.find(tab => tab.dataset.tab === targetTab);
    if (!targetEl && visibleTabs.length > 0) {
        targetTab = visibleTabs[0].dataset.tab;
    }

    tabs.forEach(tab => {
        if (tab.dataset.tab === targetTab && !tab.classList.contains("hidden")) {
            tab.classList.add("active");
        } else {
            tab.classList.remove("active");
        }
    });

    const fields = document.querySelectorAll("#form-fields > [data-phase]");
    fields.forEach(field => {
        if (field.dataset.phase === targetTab) {
            field.classList.remove("hidden");
        } else {
            field.classList.add("hidden");
        }
    });

    if (window.GamepadService) {
        window.GamepadService.setPhase(targetTab);
        window.GamepadService.renderKeybindBadges(document.getElementById("form-fields"), targetTab);
    }
}


function fieldPoints(field, value) {
    if (!field) {
        return 0;
    }
    const type = String(field.type || "").toLowerCase();
    const pointsPer = Number(field.pointsPer || 0);

    if (type === "counter" || type === "number" || type === "rating" || type === "slider" || type === "range" || type === "timer") {
        const number = Number(value) || 0;
        return number * pointsPer;
    }

    if (type === "checkbox" || type === "toggle" || type === "boolean") {
        return value ? pointsPer : 0;
    }

    if (type === "select" || type === "radio") {
        const options = field.options || [];
        const match = options.find((option) => option.value === value || option.label === value);
        return match ? Number(match.points || 0) : 0;
    }

    if (type === "multiselect" && Array.isArray(value)) {
        const options = field.options || [];
        return value.reduce((sum, v) => {
            const match = options.find((option) => option.value === v || option.label === v);
            return sum + (match ? Number(match.points || 0) : 0);
        }, 0);
    }

    return 0;
}

function formatNumber(value) {
    return Number.isInteger(value) ? value.toString() : Number(value).toFixed(2);
}
