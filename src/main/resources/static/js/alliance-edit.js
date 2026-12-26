(function () {
    'use strict';

    const { request, requireAuth, showToast, setUserBadge, setActiveNav,
            adjustNavForRole, wireLogout, initTheme, wireThemeToggle, isAdmin } = window.Obsidianscout;

    let currentUser = null;
    let allianceId = null;
    let alliance = null;
    let isAllianceAdmin = false;

    // Collaboration & Editor State
    const Collab = window.ObsidianscoutConfigCollab || null;
    let collab = null;
    let collabStatusBar = null;
    let viewKeys = [];          // live-editing key of each entry in currentConfig.fields
    let rawBase = null;         // the view the raw JSON text was last synced from
    let rawStale = false;       // others changed the config while the raw JSON editor had focus
    let activeConfigKind = "game";
    let currentConfig = { version: 1, title: "ObsidianScout Alliance Form", fields: [], analytics: [] };

    // DOM Elements
    let allianceNameInput, allianceYearInput, allianceEventCodeInput, allianceNotesInput, btnSaveDetails;
    let memberChipsList, inviteFormContainer, formInviteTeam, inviteTeamNumberInput;
    let editor, saveButton, exportButton, importInput;
    let btnVisual, btnRaw, containerVisual, containerRaw;
    let configTitleInput, configVersionInput, btnAddField, btnAddSection, visualFieldsList;
    let configModeButtons;
    let allianceActiveToggle, btnImportLocal;

    const configModes = {
        game: {
            kindName: "Game form",
            defaultTitle: "Alliance Scouting Form",
            exportName: "alliance-match-config.json"
        },
        pit: {
            kindName: "Pit form",
            defaultTitle: "Alliance Pit Scouting",
            exportName: "alliance-pit-config.json"
        },
        qual: {
            kindName: "Qualitative form",
            defaultTitle: "Alliance Qualitative Scouting",
            exportName: "alliance-qualitative-config.json"
        }
    };

    function supportsPointsConfig() {
        return activeConfigKind === "game";
    }

    function supportsPhasesConfig() {
        return activeConfigKind === "game";
    }

    function canonicalizeFieldType(rawType) {
        if (!rawType) return "text";
        const t = String(rawType).toLowerCase().trim();
        if (t === "counter") return "counter";
        if (t === "number" || t === "int" || t === "integer" || t === "float") return "number";
        if (t === "rating" || t === "stars" || t === "star") return "rating";
        if (t === "checkbox" || t === "toggle" || t === "bool" || t === "boolean") return "checkbox";
        if (t === "select" || t === "dropdown" || t === "choice") return "select";
        if (t === "section" || t === "section_header" || t === "header") return "section";
        if (t === "textarea" || t === "notes" || t === "note" || t === "paragraph") return "textarea";
        if (t === "text" || t === "static" || t === "label") return "text";
        if (t === "image" || t === "photo" || t === "image_upload") return "image";
        return t;
    }

    // ─────────────────────────────────────────────────────────────────
    // Init
    // ─────────────────────────────────────────────────────────────────

    async function init() {
        initTheme();
        currentUser = await requireAuth();
        if (!currentUser) return;

        setUserBadge(currentUser);
        setActiveNav();
        adjustNavForRole(currentUser);
        wireLogout();
        wireThemeToggle();

        // Parse query parameter id
        const urlParams = new URLSearchParams(window.location.search);
        allianceId = (urlParams.get('id') || '').trim();

        if (!allianceId) {
            showToast('Invalid alliance ID', 'error');
            setTimeout(() => window.location.href = '/alliances', 1500);
            return;
        }

        // DOM elements lookup
        allianceNameInput = document.getElementById('alliance-name');
        allianceYearInput = document.getElementById('alliance-year');
        allianceEventCodeInput = document.getElementById('alliance-event-code');
        allianceNotesInput = document.getElementById('alliance-notes');
        btnSaveDetails = document.getElementById('btn-save-details');
        memberChipsList = document.getElementById('member-chips-list');
        inviteFormContainer = document.getElementById('invite-form-container');
        formInviteTeam = document.getElementById('form-invite-team');
        inviteTeamNumberInput = document.getElementById('invite-team-number');
        allianceActiveToggle = document.getElementById('alliance-active-toggle');
        btnImportLocal = document.getElementById('config-import-local');

        editor = document.getElementById("config-editor");
        saveButton = document.getElementById("config-save");
        exportButton = document.getElementById("config-export");
        importInput = document.getElementById("config-import");
        btnVisual = document.getElementById("btn-visual-editor");
        btnRaw = document.getElementById("btn-raw-editor");
        containerVisual = document.getElementById("visual-editor-container");
        containerRaw = document.getElementById("raw-editor-container");
        configTitleInput = document.getElementById("config-title");
        configVersionInput = document.getElementById("config-version");
        btnAddField = document.getElementById("btn-add-field");
        btnAddSection = document.getElementById("btn-add-section");
        visualFieldsList = document.getElementById("visual-fields-list");
        configModeButtons = document.querySelectorAll("[data-config-kind]");

        await loadAllianceData();
        setupFormListeners();
        setupEditorTabListeners();
        setupRawEditorBroadcast();

        // Connect collaborative WebSocket for the initial game form
        connectCollaboration(allianceId, activeConfigKind);

        initSharedDataSection();
    }

    // ─────────────────────────────────────────────────────────────────
    // Load Alliance Data
    // ─────────────────────────────────────────────────────────────────

    async function loadAllianceData() {
        try {
            alliance = await request(`/api/alliances/${allianceId}`);
            if (!alliance) throw new Error("No alliance found");

            document.getElementById('alliance-page-title').textContent = `Edit Alliance: ${alliance.name}`;
            
            // Populate inputs
            allianceNameInput.value = alliance.name || '';
            allianceYearInput.value = alliance.year || '';
            allianceEventCodeInput.value = alliance.eventCode || '';
            allianceNotesInput.value = alliance.notes || '';

            // Check permissions
            const myMembership = alliance.members.find(m => m.teamNumber === currentUser?.teamNumber);
            const isSuperAdmin = currentUser?.role === 'SUPERADMIN';
            isAllianceAdmin = isSuperAdmin || Boolean(myMembership && myMembership.status === 'ADMIN' && isAdmin(currentUser?.role));

            if (allianceActiveToggle && myMembership) {
                allianceActiveToggle.checked = !!myMembership.active;
            }

            if (!isAllianceAdmin) {
                // Disable Details
                allianceNameInput.disabled = true;
                allianceYearInput.disabled = true;
                allianceEventCodeInput.disabled = true;
                allianceNotesInput.disabled = true;
                if (btnSaveDetails) btnSaveDetails.style.display = 'none';

                // Hide Invite
                if (inviteFormContainer) inviteFormContainer.style.display = 'none';

                // Lock Config Editor
                if (saveButton) {
                    saveButton.disabled = true;
                    saveButton.textContent = "Alliance Config (ReadOnly)";
                }
                if (btnAddField) btnAddField.style.display = 'none';
                if (btnAddSection) btnAddSection.style.display = 'none';
                if (configTitleInput) configTitleInput.disabled = true;
                if (configVersionInput) configVersionInput.disabled = true;
                if (importInput) importInput.parentElement.style.display = 'none';
                if (btnImportLocal) btnImportLocal.style.display = 'none';
            }

            renderMembersList();
            renderValidationAlert(alliance.validation);
        } catch (err) {
            console.error('Failed to load alliance:', err);
            showToast('Failed to load alliance data: ' + err.message, 'error');
            setTimeout(() => window.location.href = '/alliances', 2000);
        }
    }

    function escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function renderValidationAlert(validation) {
        let box = document.getElementById('alliance-config-warning-box');
        if (!validation || !validation.isMisconfigured || !validation.issues || validation.issues.length === 0) {
            if (box) box.remove();
            return;
        }

        if (!box) {
            box = document.createElement('div');
            box.id = 'alliance-config-warning-box';
            const tabs = document.getElementById('alliance-page-tabs');
            if (tabs && tabs.parentNode) {
                tabs.parentNode.insertBefore(box, tabs);
            }
        }

        box.className = 'alert alert-warning mb-24';
        box.style.background = 'rgba(245, 158, 11, 0.12)';
        box.style.border = '1px solid rgba(245, 158, 11, 0.4)';
        box.style.borderRadius = 'var(--radius-sm)';
        box.style.padding = '16px';
        box.style.color = 'var(--text, #1e293b)';

        const issuesHtml = validation.issues.map((issue, idx) => `
            <li style="margin-bottom: 10px;">
                <div style="font-weight: 700; color: #b45309;">
                    ${idx + 1}. ${escapeHtml(issue.category)} <span style="font-weight: 400; opacity: 0.85; font-size: 12px;">— ${escapeHtml(issue.location)}</span>
                </div>
                <div style="font-size: 13px; margin-top: 2px;">
                    <strong style="color: #dc2626;">Error:</strong> ${escapeHtml(issue.error)}
                </div>
                <div style="font-size: 13px; margin-top: 2px;">
                    <strong style="color: #059669;">Fix:</strong> ${escapeHtml(issue.fixAction)}
                </div>
                <div style="font-size: 12px; margin-top: 2px; color: var(--muted, #64748b);">
                    <em>Impact:</em> ${escapeHtml(issue.impact)}
                </div>
            </li>
        `).join('');

        box.innerHTML = `
            <div style="display: flex; align-items: flex-start; gap: 12px;">
                <span style="font-size: 24px; line-height: 1;">⚠️</span>
                <div style="flex: 1;">
                    <div style="font-size: 15px; font-weight: 700; margin-bottom: 4px; color: #b45309;">
                        Alliance Configuration Incomplete (${validation.issues.length} issue${validation.issues.length === 1 ? '' : 's'})
                    </div>
                    <p style="margin: 0 0 12px 0; font-size: 13px; line-height: 1.5; color: var(--muted, #64748b);">
                        This alliance is active or missing required setup. Because of this, scouting forms and match schedules are automatically falling back to individual team local settings. Please resolve the following errors:
                    </p>
                    <ul style="margin: 0; padding-left: 18px; font-size: 13px; line-height: 1.5;">
                        ${issuesHtml}
                    </ul>
                </div>
            </div>
        `;
    }

    // ─────────────────────────────────────────────────────────────────
    // Render Members
    // ─────────────────────────────────────────────────────────────────

    function renderMembersList() {
        if (!memberChipsList) return;

        const members = alliance.members || [];
        const isUserAppAdmin = isAdmin(currentUser?.role);
        const canManage = isAllianceAdmin || isUserAppAdmin;

        memberChipsList.innerHTML = members.map(m => {
            const cls = m.status.toLowerCase();
            const label = m.status.charAt(0) + m.status.slice(1).toLowerCase();
            const canRemove = canManage && m.teamNumber !== currentUser?.teamNumber;
            
            // Can leave if not the last admin
            const isSelf = m.teamNumber === currentUser?.teamNumber && 
                (m.status !== 'ADMIN' || members.filter(x => x.status === 'ADMIN').length > 1);

            const canPromote = canManage && m.status === 'ACCEPTED';
            const promoteBtn = canPromote ? `<button class="promote-member btn-xs ghost" style="padding:1px 6px; font-size:10px; margin-left:6px; border-radius:var(--radius-sm);" type="button" data-team="${m.teamNumber}" title="Promote to Admin">Make Admin</button>` : '';
            const statusLabel = m.active ? `${label} (Active)` : `${label} (Inactive)`;

            return `<span class="member-chip ${cls}" title="Team ${m.teamNumber} — ${statusLabel}">
                Team ${m.teamNumber}
                <span style="opacity:0.55;font-weight:400;margin-left:2px;">(${statusLabel})</span>
                ${promoteBtn}
                ${(canRemove || isSelf) ? `<button class="remove-member" type="button" data-team="${m.teamNumber}" title="Remove team" aria-label="Remove Team ${m.teamNumber}">×</button>` : ''}
            </span>`;
        }).join('');
    }

    // ─────────────────────────────────────────────────────────────────
    // Actions & Event Listeners
    // ─────────────────────────────────────────────────────────────────

    function setupFormListeners() {
        // Details save
        document.getElementById('form-alliance-details')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const name = allianceNameInput.value.trim();
            const yearVal = allianceYearInput.value.trim();
            const year = yearVal ? parseInt(yearVal) : null;
            const eventCode = allianceEventCodeInput.value.trim() || null;
            const notes = allianceNotesInput.value.trim() || null;

            if (!name) {
                showToast("Alliance name is required", "error");
                window.Obsidianscout?.setButtonLoading(btnSaveDetails, false);
                return;
            }
            window.Obsidianscout?.setButtonLoading(btnSaveDetails, true, "Saving...");

            try {
                await request(`/api/alliances/${allianceId}`, {
                    method: 'PUT',
                    json: { name, year, eventCode, notes }
                });
                showToast('Alliance details updated!', 'success');
                await loadAllianceData();
            } catch (err) {
                showToast('Failed to save details: ' + err.message, 'error');
            } finally {
                window.Obsidianscout?.setButtonLoading(btnSaveDetails, false);
            }
        });

        // Invite team
        formInviteTeam?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const teamNumber = parseInt(inviteTeamNumberInput.value);
            const sendBtn = document.getElementById('btn-send-invite');
            if (!teamNumber || teamNumber <= 0) {
                showToast("Please enter a valid team number", "error");
                window.Obsidianscout?.setButtonLoading(sendBtn, false);
                return;
            }

            window.Obsidianscout?.setButtonLoading(sendBtn, true, "Sending...");

            try {
                await request(`/api/alliances/${allianceId}/invite`, {
                    method: 'POST',
                    json: { partnerTeamNumber: teamNumber }
                });
                showToast(`Invite sent to Team ${teamNumber}!`, 'success');
                inviteTeamNumberInput.value = '';
                await loadAllianceData();
            } catch (err) {
                showToast('Failed to send invite: ' + err.message, 'error');
            } finally {
                window.Obsidianscout?.setButtonLoading(sendBtn, false);
            }
        });

        // Delegate member actions
        document.addEventListener('click', async (e) => {
            const promoteBtn = e.target.closest('.promote-member');
            if (promoteBtn) {
                const teamNumber = parseInt(promoteBtn.dataset.team);
                if (await window.Obsidianscout.confirmDialog(`Promote Team ${teamNumber} to alliance admin?`)) {
                    try {
                        await request(`/api/alliances/${allianceId}/members/${teamNumber}/promote`, { method: 'POST' });
                        showToast(`Team ${teamNumber} promoted to admin.`, 'success');
                        await loadAllianceData();
                    } catch (err) {
                        showToast('Failed to promote: ' + err.message, 'error');
                    }
                }
                return;
            }

            const removeBtn = e.target.closest('.remove-member');
            if (removeBtn) {
                const teamNumber = parseInt(removeBtn.dataset.team);
                const isSelf = teamNumber === currentUser?.teamNumber;
                const msg = isSelf
                    ? 'Leave this alliance? You will no longer see their scouting data.'
                    : `Remove Team ${teamNumber} from this alliance?`;
                
                if (await window.Obsidianscout.confirmDialog(msg, { danger: true })) {
                    try {
                        await request(`/api/alliances/${allianceId}/members/${teamNumber}`, { method: 'DELETE' });
                        showToast(isSelf ? 'You left the alliance.' : `Team ${teamNumber} removed.`, 'success');
                        if (isSelf) {
                            window.location.href = '/alliances';
                        } else {
                            await loadAllianceData();
                        }
                    } catch (err) {
                        showToast('Failed: ' + err.message, 'error');
                    }
                }
            }
        });

        // Toggle Active status from edit page
        allianceActiveToggle?.addEventListener('change', async (e) => {
            const active = e.target.checked;
            try {
                await request(`/api/alliances/${allianceId}/toggle-active`, {
                    method: 'POST',
                    json: { active }
                });
                showToast(active ? 'Alliance activated!' : 'Alliance deactivated.', 'success');
                await loadAllianceData();
            } catch (err) {
                showToast('Failed to toggle active status: ' + err.message, 'error');
                e.target.checked = !active;
            }
        });

        // Import Local config
        btnImportLocal?.addEventListener('click', async () => {
            let apiPath = "/api/config";
            if (activeConfigKind === "pit") {
                apiPath = "/api/pit-config";
            } else if (activeConfigKind === "qual") {
                apiPath = "/api/qual-config";
            }

            try {
                const localConfig = await request(apiPath + "?local=true");
                const text = JSON.stringify(localConfig, null, 2);
                if (isValidJson(text)) {
                    editor.value = text;
                    currentConfig = localConfig;
                    if (!currentConfig.fields) currentConfig.fields = [];
                    if (!currentConfig.analytics) currentConfig.analytics = [];

                    configTitleInput.value = currentConfig.title || "";
                    configVersionInput.value = currentConfig.version || 1;

                    updateRawFromVisual();
                    renderVisualFields();
                    showToast("Imported local team configurations!", "success");
                    setTimeout(loadAllianceData, 400);
                }
            } catch (err) {
                showToast("Failed to import local config: " + err.message, "error");
            }
        });
    }

    // ─────────────────────────────────────────────────────────────────
    // Config Editors Tabs & Buttons Setup
    // ─────────────────────────────────────────────────────────────────

    function setupEditorTabListeners() {
        // Sub-tab switching (Visual vs Raw JSON)
        if (btnVisual && btnRaw && containerVisual && containerRaw) {
            btnVisual.addEventListener("click", () => {
                const text = editor.value.trim();
                if (!isValidJson(text)) {
                    showToast("Raw JSON is invalid. Fix syntax errors before switching to Visual Editor.", "error");
                    return;
                }
                try {
                    if (collab) {
                        commitRawEditor();
                        applyView(collab.lastView);
                    } else {
                        currentConfig = JSON.parse(text);
                        if (!currentConfig.fields) currentConfig.fields = [];
                        if (!currentConfig.analytics) currentConfig.analytics = [];
                    }

                    configTitleInput.value = currentConfig.title || "";
                    configVersionInput.value = currentConfig.version || 1;

                    renderVisualFields();

                    btnRaw.classList.remove("active");
                    btnVisual.classList.add("active");
                    containerRaw.classList.add("hidden");
                    containerVisual.classList.remove("hidden");
                } catch (err) {
                    showToast("Failed to parse config properties", "error");
                }
            });
            
            btnRaw.addEventListener("click", () => {
                updateRawFromVisual();
                btnVisual.classList.remove("active");
                btnRaw.classList.add("active");
                containerVisual.classList.add("hidden");
                containerRaw.classList.remove("hidden");
            });
        }

        // Form kind tabs (Game, Pit, Qualitative)
        configModeButtons.forEach((button) => {
            button.addEventListener("click", () => {
                const nextKind = button.dataset.configKind;
                if (!nextKind || nextKind === activeConfigKind || !configModes[nextKind]) return;

                activeConfigKind = nextKind;
                configModeButtons.forEach((btn) => {
                    btn.classList.toggle("active", btn.dataset.configKind === activeConfigKind);
                });

                // Reconnect WebSocket for this config kind
                connectCollaboration(allianceId, activeConfigKind);
            });
        });

        // Config metadata change hooks
        if (configTitleInput) configTitleInput.addEventListener("input", updateRawFromVisual);
        if (configVersionInput) configVersionInput.addEventListener("input", updateRawFromVisual);

        // Add Field and Add Section
        if (btnAddField) btnAddField.addEventListener("click", addField);
        if (btnAddSection) btnAddSection.addEventListener("click", addSectionHeader);

        // Save. Live edits already autosave, so this just makes sure they're stored; offline it merges with
        // the latest stored form and saves over REST.
        saveButton?.addEventListener("click", async () => {
            const text = editor.value.trim();
            if (!isValidJson(text)) {
                showToast("Config JSON is invalid", "error");
                return;
            }
            const blankOptionError = window.ObsidianscoutConfigDuplicates && window.ObsidianscoutConfigDuplicates.blankOptionError(JSON.parse(text));
            if (blankOptionError) {
                showToast(blankOptionError, "error");
                return;
            }
            if (!collab) return;
            if (!containerRaw.classList.contains("hidden")) commitRawEditor();
            const configUrl = `/api/alliances/${allianceId}/config/${activeConfigKind}`;
            saveButton.disabled = true;
            try {
                if (collab.isLive) {
                    await collab.saveVersion();
                } else {
                    await collab.saveViaRest(
                        () => request(configUrl),
                        (doc) => request(configUrl, { method: "PUT", json: doc })
                    );
                }
                showToast("Alliance config saved", "success");
                setTimeout(loadAllianceData, 400);
            } catch (err) {
                showToast(err.message || "Save failed", "error");
            } finally {
                saveButton.disabled = !canEditConfig();
            }
        });

        // Export config
        exportButton?.addEventListener("click", () => {
            updateRawFromVisual();
            const blob = new Blob([editor.value], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const link = document.createElement("a");
            link.href = url;
            link.download = configModes[activeConfigKind].exportName;
            link.click();
            URL.revokeObjectURL(url);
        });

        // Import config
        importInput?.addEventListener("change", () => {
            const file = importInput.files[0];
            if (!file) return;

            const reader = new FileReader();
            reader.onload = () => {
                const text = reader.result;
                if (isValidJson(text)) {
                    editor.value = text;
                    try {
                        currentConfig = JSON.parse(text);
                        if (!currentConfig.fields) currentConfig.fields = [];
                        if (!currentConfig.analytics) currentConfig.analytics = [];
                        
                        configTitleInput.value = currentConfig.title || "";
                        configVersionInput.value = currentConfig.version || 1;

                        updateRawFromVisual();
                        renderVisualFields();
                        showToast("Config imported and updated", "success");
                    } catch (err) {
                        showToast("Imported JSON structure has errors", "error");
                    }
                } else {
                    showToast("Invalid JSON file", "error");
                }
            };
            reader.readAsText(file);
        });
    }

    // ─────────────────────────────────────────────────────────────────
    // Live editing (see /js/services/config-collab.js)
    // ─────────────────────────────────────────────────────────────────

    function projectTop(doc) {
        // Keep an emptied title empty (instead of the default) so it doesn't jump back while being retyped.
        const top = cleanConfigForEditor({
            title: typeof doc.title === "string" ? doc.title : configModes[activeConfigKind].defaultTitle,
            version: doc.version,
            fields: [],
            analytics: Array.isArray(doc.analytics) ? doc.analytics : []
        });
        delete top.fields;
        return top;
    }

    function projectField(field) {
        if (!field || typeof field !== "object" || Array.isArray(field)) return null;
        try {
            return cleanFieldForEditor({ ...field });
        } catch (e) {
            return field;
        }
    }

    async function connectCollaboration(allianceId, kind) {
        if (collab) collab.close();
        collab = null;
        viewKeys = [];

        const existing = document.getElementById('collaboration-bar');
        if (existing) existing.remove();
        const cardHeader = document.querySelector('main.main-content h1').parentElement;
        const host = document.createElement('div');
        host.id = 'collaboration-bar';
        cardHeader.appendChild(host);
        if (!Collab) return;
        collabStatusBar = Collab.createStatusBar(host);

        const session = new Collab.ConfigCollabSession({
            url: `/api/alliances/${allianceId}/collaborate/${kind}`,
            projectField,
            projectRest: projectTop,
            onView: (view) => { if (collab === session) applyView(view); },
            onStatus: (status) => { if (collab === session) showCollabStatus(status); },
            onPresence: (editors) => {
                if (collab !== session) return;
                collabStatusBar.setEditors(editors, session.sid);
                Collab.decorateCards(visualFieldsList, editors, session.sid);
            },
            onNotice: (level, message) => {
                if (collab !== session || !message) return;
                showToast(message, level === "error" ? "error" : (level === "success" ? "success" : "info"));
            }
        });
        collab = session;
        showCollabStatus(session.status);

        // Show the stored form right away; the live connection then takes over (or Save falls back to REST).
        let stored = {};
        try {
            stored = await request(`/api/alliances/${allianceId}/config/${kind}`) || {};
        } catch (err) {
            console.warn("Could not load the alliance form", err);
        }
        if (collab !== session) return;
        applyView(session.load(stored));
        session.connect();
    }

    /** Shows the live config (as this editor displays it) without losing the user's place. */
    function applyView(view) {
        if (!view) return;
        const autoIds = new Map();
        (currentConfig.fields || []).forEach((f, i) => {
            if (f && f._autoId && viewKeys[i]) autoIds.set(viewKeys[i], f._autoId);
        });
        currentConfig = JSON.parse(JSON.stringify(view.doc));
        currentConfig.fields.forEach((f, i) => {
            const autoId = autoIds.get(view.keys[i]);
            if (f && autoId && autoId === f.id) f._autoId = autoId;
        });
        viewKeys = view.keys.slice();

        setInputValue(configTitleInput, currentConfig.title || "", (a, b) => a.trim() === b);
        setInputValue(configVersionInput, String(currentConfig.version || 1), (a, b) => String(Number(a) || 1) === b);

        if (document.activeElement === editor) {
            rawStale = true;
        } else {
            editor.value = JSON.stringify(view.doc, null, 2);
            rawBase = view;
            rawStale = false;
        }
        Collab.preserveFocus(visualFieldsList, renderVisualFields);
        Collab.decorateCards(visualFieldsList, collab ? collab.editors : [], collab ? collab.sid : null);
    }

    function setInputValue(input, value, same) {
        if (!input || same(input.value, value)) return;
        const focused = document.activeElement === input;
        const start = input.selectionStart;
        const end = input.selectionEnd;
        input.value = value;
        if (focused && typeof start === "number") {
            try { input.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length)); } catch (e) { /* number inputs */ }
        }
    }

    function canEditConfig() {
        if (collab && collab.status === "readonly") return false;
        return isAllianceAdmin;
    }

    function showCollabStatus(status) {
        if (collabStatusBar) collabStatusBar.update(status);
        if (status === "readonly") {
            visualFieldsList.classList.add("view-only-editor");
            if (saveButton) {
                saveButton.disabled = true;
                saveButton.textContent = "Alliance Config (ReadOnly)";
            }
        } else if (saveButton && canEditConfig()) {
            saveButton.textContent = status === "live" ? "Save now" : "Save config";
            saveButton.title = status === "live" ? "Changes save automatically." : "";
        }
        const actionBar = document.getElementById("config-action-bar");
        if (actionBar && window.ObsidianscoutActionBar) {
            const live = status === "live";
            if (live !== (actionBar.dataset.actionBarAuto === "true")) {
                window.ObsidianscoutActionBar.setAuto(actionBar, live);
            }
        }
    }

    /** Sends edits typed into the raw JSON editor, merged with anything others changed meanwhile. */
    function commitRawEditor() {
        if (!collab || !canEditConfig()) return false;
        let parsed;
        try { parsed = JSON.parse(editor.value); } catch (e) { return false; }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
        rawBase = collab.commit(parsed, rawBase || collab.lastView);
        if (rawStale && document.activeElement !== editor) {
            editor.value = JSON.stringify(collab.lastView.doc, null, 2);
            rawBase = collab.lastView;
            rawStale = false;
        }
        return true;
    }

    function setupRawEditorBroadcast() {
        let rawEditTimer = null;
        editor.addEventListener("input", () => {
            clearTimeout(rawEditTimer);
            rawEditTimer = setTimeout(commitRawEditor, 400);
        });
        editor.addEventListener("blur", () => {
            clearTimeout(rawEditTimer);
            commitRawEditor();
            if (rawStale && collab) {
                editor.value = JSON.stringify(collab.lastView.doc, null, 2);
                rawBase = collab.lastView;
                rawStale = false;
            }
        });
        visualFieldsList.addEventListener("focusin", (e) => {
            const card = e.target.closest("[data-collab-key]");
            if (collab) collab.setFocus(card ? card.dataset.collabKey : null);
        });
        visualFieldsList.addEventListener("focusout", () => {
            setTimeout(() => {
                if (collab && !visualFieldsList.contains(document.activeElement)) collab.setFocus(null);
            }, 0);
        });
        window.addEventListener("beforeunload", (e) => {
            if (collab && collab.hasUnsavedChanges && !collab.isLive) {
                e.preventDefault();
                e.returnValue = "";
            }
        });
    }

    // ─────────────────────────────────────────────────────────────────
    // Visual Editor Logic (DOM Builders)
    // ─────────────────────────────────────────────────────────────────

    function renderVisualFields() {
        if (!visualFieldsList) return;
        
        if (!isAllianceAdmin && !isAdmin(currentUser?.role)) {
            visualFieldsList.classList.add("view-only-editor");
        } else {
            visualFieldsList.classList.remove("view-only-editor");
        }

        visualFieldsList.innerHTML = "";
        refreshDuplicateWarning();

        const fields = currentConfig.fields || [];
        if (fields.length === 0) {
            const emptyNotice = document.createElement("div");
            emptyNotice.className = "notice";
            emptyNotice.style.textAlign = "center";
            emptyNotice.style.padding = "24px";
            emptyNotice.textContent = "No fields configured. Click '+ Add Field' to start building!";
            visualFieldsList.appendChild(emptyNotice);
            return;
        }

        const hasManualSections = fields.some((field) => field.type === "section");
        if (hasManualSections || !supportsPhasesConfig()) {
            fields.forEach((field, index) => {
                const cardNode = createFieldCard(field, index);
                visualFieldsList.appendChild(cardNode);
            });
            return;
        }

        const groups = [
            { key: "auto", title: "Auto" },
            { key: "teleop", title: "Teleop" },
            { key: "endgame", title: "Endgame" },
            { key: "", title: "General" }
        ];

        groups.forEach((group) => {
            const groupFields = fields.filter((field) => {
                const phase = resolveFieldPhase(field);
                if (!group.key) return !phase;
                return phase === group.key;
            });
            if (!groupFields.length) return;

            const header = document.createElement("div");
            header.className = "form-section";
            const headerTitle = document.createElement("h3");
            headerTitle.textContent = group.title;
            header.appendChild(headerTitle);
            visualFieldsList.appendChild(header);

            groupFields.forEach((field) => {
                const fieldIndex = fields.indexOf(field);
                const cardNode = createFieldCard(field, fieldIndex);
                visualFieldsList.appendChild(cardNode);
            });
        });
    }

    function createFieldCard(field, index) {
        const card = document.createElement("div");
        card.className = "field-card";
        if (viewKeys[index]) card.dataset.collabKey = viewKeys[index];
        
        const canonicalType = canonicalizeFieldType(field.type);
        field.type = canonicalType;
        if (canonicalType === "section") {
            card.classList.add("field-card-section");
        }

        // Header
        const header = document.createElement("div");
        header.className = "field-card-header";
        
        const title = document.createElement("h4");
        title.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? (Obsidianscout.localize(field.label) || `Field ${index + 1}`) : (field.label || `Field ${index + 1}`);
        
        const controls = document.createElement("div");
        controls.className = "field-card-controls";
        
        const typeBadge = document.createElement("span");
        typeBadge.className = "type-badge";
        typeBadge.textContent = canonicalType === "section" ? "section header" : canonicalType;
        controls.appendChild(typeBadge);
        
        // Move Up
        const btnUp = document.createElement("button");
        btnUp.type = "button";
        btnUp.className = "btn-control-icon";
        btnUp.innerHTML = "▲";
        btnUp.title = "Move Up";
        btnUp.disabled = index === 0;
        btnUp.addEventListener("click", () => moveField(index, -1));
        controls.appendChild(btnUp);
        
        // Move Down
        const btnDown = document.createElement("button");
        btnDown.type = "button";
        btnDown.className = "btn-control-icon";
        btnDown.innerHTML = "▼";
        btnDown.title = "Move Down";
        btnDown.disabled = index === currentConfig.fields.length - 1;
        btnDown.addEventListener("click", () => moveField(index, 1));
        controls.appendChild(btnDown);
        
        // Delete
        const btnDel = document.createElement("button");
        btnDel.type = "button";
        btnDel.className = "btn-control-icon delete";
        btnDel.innerHTML = '<span class="material-symbols-outlined">delete</span>';
        btnDel.title = "Delete Field";
        btnDel.addEventListener("click", () => deleteField(index));
        controls.appendChild(btnDel);
        
        header.appendChild(title);
        header.appendChild(controls);
        card.appendChild(header);
        
        // Body
        const body = document.createElement("div");
        body.className = "field-card-body";
        
        // Label Input
        const divLabel = document.createElement("div");
        divLabel.className = "field";
        const labelTag = document.createElement("label");
        labelTag.textContent = canonicalType === "section" ? 'Section Title' : 'Field Label';
        const inputLabel = document.createElement("input");
        inputLabel.type = "text";
        inputLabel.value = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : (field.label || "");
        inputLabel.placeholder = canonicalType === "section" ? "e.g. Autonomous, Teleop, Endgame" : "e.g. Teleop Cycles";
        inputLabel.addEventListener("input", (e) => {
            const lang = (window.Obsidianscout && typeof Obsidianscout.safeGetItem === 'function') ? (Obsidianscout.safeGetItem('obsidianscout:lang') || 'en') : 'en';
            const val = e.target.value;
            if (field && typeof field.label === 'object' && field.label !== null) {
                field.label[lang] = val;
            } else {
                field.label = val;
            }
            title.textContent = val || `Field ${index + 1}`;
            
            // Auto-slugify ID
            const inputId = divId.querySelector("input");
            if (inputId && shouldAutoUpdateId(field, inputId.value)) {
                const base = slugify(e.target.value);
                const autoId = ensureUniqueSlug(base, collectFieldIds(index, field));
                field.id = autoId;
                field._autoId = autoId;
                inputId.value = autoId;
            }
            updateRawFromVisual();
        });
        divLabel.appendChild(labelTag);
        divLabel.appendChild(inputLabel);
        body.appendChild(divLabel);
        
        // ID Input
        const divId = document.createElement("div");
        divId.className = "field";
        const labelId = document.createElement("label");
        labelId.textContent = 'Field ID / Slug';
        const inputId = document.createElement("input");
        inputId.type = "text";
        inputId.value = field.id || "";
        inputId.placeholder = canonicalType === "section" ? "e.g. sec_teleop" : "e.g. teleopCycles";
        inputId.addEventListener("input", (e) => {
            field.id = e.target.value;
            field._autoId = null;
            updateRawFromVisual();
        });
        divId.appendChild(labelId);
        divId.appendChild(inputId);
        body.appendChild(divId);
        
        // Type Select
        const divType = document.createElement("div");
        divType.className = "field";
        const labelType = document.createElement("label");
        labelType.textContent = 'Type';
        const selectType = document.createElement("select");
        const standardTypes = [
            { value: "counter", label: "COUNTER (+ / -)" },
            { value: "number", label: "NUMBER" },
            { value: "rating", label: "RATING (1-5)" },
            { value: "checkbox", label: "CHECKBOX / TOGGLE" },
            { value: "select", label: "DROPDOWN (SELECT)" },
            { value: "section", label: "SECTION HEADER" },
            { value: "text", label: "TEXT (STATIC DISPLAY)" },
            { value: "textarea", label: "TEXTAREA (INPUT)" },
            { value: "image", label: "IMAGE (PHOTO UPLOAD)" }
        ];

        const typesList = [...standardTypes];
        if (!typesList.some(t => t.value === canonicalType)) {
            typesList.push({ value: canonicalType, label: String(field.type).toUpperCase() });
        }

        typesList.forEach((t) => {
            const opt = document.createElement("option");
            opt.value = t.value;
            opt.textContent = t.label;
            opt.selected = canonicalType === t.value;
            selectType.appendChild(opt);
        });
        selectType.addEventListener("change", (e) => {
            field.type = canonicalizeFieldType(e.target.value);
            if (field.type === "text" || field.type === "section") {
                field.required = false;
            }
            if (field.type === "select" && !field.options) {
                field.options = [];
            }
            if ((field.type === "number" || field.type === "counter" || field.type === "rating") && field.min === undefined) {
                field.min = field.type === "rating" ? 1 : 0;
                field.max = field.type === "rating" ? 5 : (field.type === "counter" ? null : 10);
                field.step = 1;
            }
            if (field.type !== "counter") {
                delete field.doubleStep;
                delete field.double_step;
            }
            if (field.type === "image" || field.type === "text" || field.type === "section" || field.type === "textarea" || field.type === "checkbox") {
                delete field.min;
                delete field.max;
                delete field.step;
                delete field.doubleStep;
                delete field.double_step;
            }
            if (field.type !== "number" && field.type !== "counter" && field.type !== "rating" && field.type !== "checkbox") {
                delete field.pointsPer;
            }
            if (field.type !== "select") {
                delete field.options;
            }
            updateRawFromVisual();
            renderVisualFields();
        });
        divType.appendChild(labelType);
        divType.appendChild(selectType);
        body.appendChild(divType);

        // Phase Select
        let divPhase = null;
        if (supportsPhasesConfig()) {
            divPhase = document.createElement("div");
            divPhase.className = "field";
            const labelPhase = document.createElement("label");
            labelPhase.textContent = 'Phase';
            const selectPhase = document.createElement("select");
            const phaseOptions = [
                { value: "", label: 'General' },
                { value: "auto", label: 'Auto' },
                { value: "teleop", label: 'Teleop' },
                { value: "endgame", label: 'Endgame' }
            ];
            phaseOptions.forEach((phase) => {
                const option = document.createElement("option");
                option.value = phase.value;
                option.textContent = phase.label;
                selectPhase.appendChild(option);
            });
            selectPhase.value = field.phase || resolveFieldPhase(field) || "";
            selectPhase.addEventListener("change", (e) => {
                field.phase = e.target.value || "";
                updateRawFromVisual();
            });
            divPhase.appendChild(labelPhase);
            divPhase.appendChild(selectPhase);
            body.appendChild(divPhase);
        }
        
        // Required Checkbox (Only for interactive fields, not static text or section headers)
        if (canonicalType !== "text" && canonicalType !== "section") {
            const divReq = document.createElement("div");
            divReq.className = "field";
            const labelReq = document.createElement("label");
            labelReq.textContent = 'Required';
            const labelWrap = document.createElement("label");
            labelWrap.style.display = "flex";
            labelWrap.style.alignItems = "center";
            labelWrap.style.gap = "8px";
            labelWrap.style.cursor = "pointer";
            labelWrap.style.height = "38px";
            labelWrap.style.margin = "0";
            labelWrap.style.boxSizing = "border-box";
            const inputReq = document.createElement("input");
            inputReq.type = "checkbox";
            inputReq.checked = !!field.required;
            inputReq.addEventListener("change", (e) => {
                field.required = e.target.checked;
                updateRawFromVisual();
            });
            labelWrap.appendChild(inputReq);
            labelWrap.appendChild(document.createTextNode(' Is Required'));
            divReq.appendChild(labelReq);
            divReq.appendChild(labelWrap);
            body.appendChild(divReq);
        }
        
        if (canonicalType !== "section") {
            // Type-specific configs
            if (field.type === "number" || field.type === "counter" || field.type === "rating") {
                const boundsDiv = document.createElement("div");
                boundsDiv.className = "field-card-body-full grid gap-12 mt-6";
                boundsDiv.style.gridTemplateColumns = "repeat(auto-fit, minmax(130px, 1fr))";
                boundsDiv.style.alignItems = "start";

                const divMin = document.createElement("div");
                divMin.className = "field";
                divMin.innerHTML = `<div style="min-height: 20px; display: flex; align-items: center; margin-bottom: 4px;"><label style="margin:0;">Min Value</label></div><input type="number" value="${field.min !== undefined ? field.min : 0}" />`;
                divMin.querySelector("input").addEventListener("input", (e) => {
                    field.min = Number(e.target.value);
                    updateRawFromVisual();
                });
                boundsDiv.appendChild(divMin);

                const supportsNoLimit = field.type === "counter" || field.type === "number";
                const isNoLimit = supportsNoLimit && (field.max === undefined || field.max === null || field.max === "");
                const divMax = document.createElement("div");
                divMax.className = "field";
                const headerMax = document.createElement("div");
                headerMax.style.minHeight = "20px";
                headerMax.style.display = "flex";
                headerMax.style.justifyContent = "space-between";
                headerMax.style.alignItems = "center";
                headerMax.style.marginBottom = "4px";
                const labelMax = document.createElement("label");
                labelMax.style.margin = "0";
                labelMax.textContent = "Max Value";
                headerMax.appendChild(labelMax);

                const inputMax = document.createElement("input");
                inputMax.type = "number";
                inputMax.value = (field.max !== undefined && field.max !== null) ? field.max : "";
                inputMax.disabled = isNoLimit;
                let inputNoLimit = null;
                inputMax.addEventListener("input", (e) => {
                    field.max = e.target.value !== "" ? Number(e.target.value) : null;
                    if (inputNoLimit && e.target.value !== "") {
                        inputNoLimit.checked = false;
                        inputMax.disabled = false;
                    }
                    updateRawFromVisual();
                });

                if (supportsNoLimit) {
                    const noLimitWrap = document.createElement("label");
                    noLimitWrap.style.display = "flex";
                    noLimitWrap.style.alignItems = "center";
                    noLimitWrap.style.gap = "4px";
                    noLimitWrap.style.cursor = "pointer";
                    noLimitWrap.style.fontSize = "11px";
                    noLimitWrap.style.fontWeight = "600";
                    noLimitWrap.style.color = "var(--muted)";
                    noLimitWrap.style.margin = "0";
                    inputNoLimit = document.createElement("input");
                    inputNoLimit.type = "checkbox";
                    inputNoLimit.checked = isNoLimit;
                    inputNoLimit.addEventListener("change", (e) => {
                        if (e.target.checked) {
                            field.max = null;
                            inputMax.value = "";
                            inputMax.disabled = true;
                        } else {
                            field.max = 10;
                            inputMax.value = "10";
                            inputMax.disabled = false;
                        }
                        updateRawFromVisual();
                    });
                    noLimitWrap.appendChild(inputNoLimit);
                    noLimitWrap.appendChild(document.createTextNode("No limit"));
                    headerMax.appendChild(noLimitWrap);
                }
                divMax.appendChild(headerMax);
                divMax.appendChild(inputMax);
                boundsDiv.appendChild(divMax);

                const divStep = document.createElement("div");
                divStep.className = "field";
                divStep.innerHTML = `<div style="min-height: 20px; display: flex; align-items: center; margin-bottom: 4px;"><label style="margin:0;">Step</label></div><input type="number" value="${field.step !== undefined ? field.step : 1}" />`;
                divStep.querySelector("input").addEventListener("input", (e) => {
                    field.step = Number(e.target.value);
                    updateRawFromVisual();
                });
                boundsDiv.appendChild(divStep);

                if (field.type === "counter") {
                    const hasDoubleStep = (field.doubleStep !== undefined && field.doubleStep !== null && field.doubleStep !== "") ||
                                          (field.double_step !== undefined && field.double_step !== null && field.double_step !== "");
                    const currentDoubleVal = hasDoubleStep ? (field.doubleStep ?? field.double_step) : "";
                    const divDoubleStep = document.createElement("div");
                    divDoubleStep.className = "field";
                    divDoubleStep.innerHTML = `
                        <div style="min-height: 20px; display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
                            <label style="margin:0;">Double Step</label>
                            <label style="display: flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 600; color: var(--muted); margin: 0; cursor: pointer;">
                                <input type="checkbox" class="enable-double-step-toggle" ${hasDoubleStep ? "checked" : ""} />
                                <span>Enable</span>
                            </label>
                        </div>
                        <input type="number" placeholder="e.g. 5" value="${currentDoubleVal}" ${!hasDoubleStep ? "disabled" : ""} />
                    `;
                    const inputDStep = divDoubleStep.querySelector("input[type='number']");
                    const toggleDStep = divDoubleStep.querySelector(".enable-double-step-toggle");
                    inputDStep.addEventListener("input", (e) => {
                        field.doubleStep = e.target.value !== "" ? Number(e.target.value) : null;
                        updateRawFromVisual();
                    });
                    toggleDStep.addEventListener("change", (e) => {
                        if (e.target.checked) {
                            inputDStep.disabled = false;
                            if (!inputDStep.value) inputDStep.value = "5";
                            field.doubleStep = Number(inputDStep.value);
                        } else {
                            inputDStep.disabled = true;
                            inputDStep.value = "";
                            field.doubleStep = null;
                            if (field.double_step !== undefined) delete field.double_step;
                        }
                        updateRawFromVisual();
                    });
                    boundsDiv.appendChild(divDoubleStep);
                }

                if (supportsPointsConfig()) {
                    const divPoints = document.createElement("div");
                    divPoints.className = "field";
                    divPoints.innerHTML = `<div style="min-height: 20px; display: flex; align-items: center; margin-bottom: 4px;"><label style="margin:0;">Points per action</label></div><input type="number" step="any" value="${field.pointsPer !== undefined ? field.pointsPer : 0}" />`;
                    divPoints.querySelector("input").addEventListener("input", (e) => {
                        field.pointsPer = Number(e.target.value);
                        updateRawFromVisual();
                    });
                    boundsDiv.appendChild(divPoints);
                }

                body.appendChild(boundsDiv);
            } else if (supportsPointsConfig() && field.type === "checkbox") {
                const divPoints = document.createElement("div");
                divPoints.className = "field";
                divPoints.innerHTML = `<div style="min-height: 20px; display: flex; align-items: center; margin-bottom: 4px;"><label style="margin:0;">Points per action</label></div><input type="number" step="any" value="${field.pointsPer !== undefined ? field.pointsPer : 0}" />`;
                divPoints.querySelector("input").addEventListener("input", (e) => {
                    field.pointsPer = Number(e.target.value);
                    updateRawFromVisual();
                });
                body.appendChild(divPoints);
            }

            if (field.type === "select") {
                const divOpts = document.createElement("div");
                divOpts.className = "field";
                divOpts.style.gridColumn = "1 / -1";
                divOpts.innerHTML = `<label>Select Options</label><div class="select-options-list grid gap-8 mt-6"></div><button type="button" class="btn btn-xs mt-6" style="padding:4px 8px;font-size:11px;">+ Add Option</button>`;
                
                const optsList = divOpts.querySelector(".select-options-list");
                const addOptBtn = divOpts.querySelector("button");

                const renderOptions = () => {
                    optsList.innerHTML = "";
                    (field.options || []).forEach((opt, optIdx) => {
                        const optRow = document.createElement("div");
                        optRow.style.display = "flex";
                        optRow.style.gap = "8px";
                        optRow.style.alignItems = "center";
                        const localizedOptLabel = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(opt.label) : (opt.label || "");
                        optRow.innerHTML = `
                            <input type="text" placeholder="Option Label" style="flex:1;" />
                            <input type="text" placeholder="Option Value" style="flex:1;" />
                            ${supportsPointsConfig() ? `<input type="number" placeholder="Points" value="${opt.points !== undefined ? opt.points : 0}" style="width:70px;" />` : ''}
                            <button type="button" class="btn-control-icon delete" title="Delete Option">×</button>
                        `;
                        const inputs = optRow.querySelectorAll("input");
                        // Set as properties rather than in the template so quotes or "<" in a label/value can't break the markup.
                        inputs[0].defaultValue = localizedOptLabel || "";
                        inputs[0].value = localizedOptLabel || "";
                        inputs[1].defaultValue = opt.value || "";
                        inputs[1].value = opt.value || "";
                        inputs[0].addEventListener("input", (ev) => {
                            const lang = (window.Obsidianscout && typeof Obsidianscout.safeGetItem === 'function') ? (Obsidianscout.safeGetItem('obsidianscout:lang') || 'en') : 'en';
                            const val = ev.target.value;
                            if (opt && typeof opt.label === 'object' && opt.label !== null) {
                                opt.label[lang] = val;
                            } else {
                                opt.label = val;
                            }
                            if (!opt.value || opt.value === opt._autoValue || opt.value === slugify(inputs[0].defaultValue)) {
                                const otherValues = (field.options || []).filter((o) => o !== opt).map((o) => o.value).filter(Boolean);
                                opt.value = ensureUniqueSlug(slugify(ev.target.value), otherValues);
                                opt._autoValue = opt.value;
                                inputs[1].value = opt.value;
                            }
                            updateRawFromVisual();
                        });
                        inputs[1].addEventListener("input", (ev) => {
                            opt.value = ev.target.value;
                            opt._autoValue = null;
                            updateRawFromVisual();
                        });
                        // A blank value would save answers as nothing; refill it from the label when left empty.
                        inputs[1].addEventListener("blur", () => {
                            if (String(opt.value ?? "").trim() || !window.ObsidianscoutConfigDuplicates) return;
                            inputs[1].value = window.ObsidianscoutConfigDuplicates.fillBlankOptionValue(opt, field.options);
                            opt._autoValue = inputs[1].value;
                            updateRawFromVisual();
                        });
                        if (supportsPointsConfig() && inputs[2]) {
                            inputs[2].addEventListener("input", (ev) => {
                                opt.points = Number(ev.target.value);
                                updateRawFromVisual();
                            });
                        }
                        optRow.querySelector(".delete").addEventListener("click", () => {
                            field.options.splice(optIdx, 1);
                            renderOptions();
                            updateRawFromVisual();
                        });
                        optsList.appendChild(optRow);
                    });
                };
                renderOptions();

                addOptBtn.addEventListener("click", () => {
                    if (!field.options) field.options = [];
                    const optNumber = field.options.length + 1;
                    const optValue = ensureUniqueSlug("option_" + optNumber, field.options.map((o) => o.value).filter(Boolean));
                    field.options.push({ label: "Option " + optNumber, value: optValue, points: 0 });
                    renderOptions();
                    updateRawFromVisual();
                });
                body.appendChild(divOpts);
            }
        }

        card.appendChild(body);
        
        // Disable controls if read-only
        if (!canEditConfig()) {
            card.querySelectorAll("input, select, textarea, button").forEach(c => c.disabled = true);
        }

        return card;
    }

    function addField() {
        const fields = currentConfig.fields || [];
        const baseSlug = "field_" + (fields.length + 1);
        const uniqueSlug = ensureUniqueSlug(baseSlug, collectFieldIds());
        
        const newField = {
            id: uniqueSlug,
            label: "New Field " + (fields.length + 1),
            type: "counter",
            min: 0,
            max: null,
            step: 1,
            required: false,
            _autoId: uniqueSlug
        };
        
        fields.push(newField);
        updateRawFromVisual();
        renderVisualFields();

        // Scroll to bottom
        setTimeout(() => {
            const cards = visualFieldsList.querySelectorAll(".field-card");
            if (cards.length) {
                cards[cards.length - 1].scrollIntoView({ behavior: 'smooth' });
                cards[cards.length - 1].querySelector("input")?.focus();
            }
        }, 80);
    }

    function addSectionHeader() {
        const fields = currentConfig.fields || [];
        const baseSlug = supportsPhasesConfig() ? "sec_teleop" : "sec_header";
        const uniqueSlug = ensureUniqueSlug(baseSlug, collectFieldIds());
        
        const newSection = {
            id: uniqueSlug,
            _autoId: uniqueSlug,
            label: "New Section",
            type: "section",
            ...(supportsPhasesConfig() ? { phase: "teleop" } : {}),
            required: false
        };
        
        fields.push(newSection);
        updateRawFromVisual();
        renderVisualFields();

        setTimeout(() => {
            const cards = visualFieldsList.querySelectorAll(".field-card");
            if (cards.length) {
                cards[cards.length - 1].scrollIntoView({ behavior: 'smooth' });
                cards[cards.length - 1].querySelector("input")?.focus();
            }
        }, 80);
    }

    function moveField(index, dir) {
        const fields = currentConfig.fields || [];
        const target = index + dir;
        if (target < 0 || target >= fields.length) return;
        const temp = fields[index];
        fields[index] = fields[target];
        fields[target] = temp;
        updateRawFromVisual();
        renderVisualFields();
    }

    function deleteField(index) {
        const [removed] = currentConfig.fields.splice(index, 1);
        const where = activeConfigKind;
        updateRawFromVisual();
        renderVisualFields();
        Obsidianscout.showUndoToast(Obsidianscout.t("config.field_deleted", "Field deleted: {name}").replace("{name}", removed.label || removed.id), {
            undo: () => {
                if (activeConfigKind !== where || currentConfig.fields.some((field) => field.id === removed.id)) return;
                currentConfig.fields.splice(Math.min(index, currentConfig.fields.length), 0, removed);
                updateRawFromVisual();
                renderVisualFields();
            }
        });
    }

    function updateRawFromVisual() {
        currentConfig.title = configTitleInput.value.trim();
        currentConfig.version = Number(configVersionInput.value) || 1;

        const cleanedConfig = cleanConfigForEditor(currentConfig);
        editor.value = JSON.stringify(cleanedConfig, null, 2);
        refreshDuplicateWarning();
        if (collab && canEditConfig()) {
            viewKeys = collab.commit(cleanedConfig).keys;
            rawBase = collab.lastView;
            rawStale = false;
        }
    }

    /** A field as the editor saves it. Stored fields are shown the same way, so untouched fields never diff. */
    function cleanFieldForEditor(field) {
        const rawType = field.type || "text";
        const canonicalType = canonicalizeFieldType(rawType);

        let normalizedLabel = "";
        if (field.label !== undefined && field.label !== null) {
            if (typeof field.label === 'string') {
                normalizedLabel = field.label.trim();
            } else if (typeof field.label === 'object') {
                const obj = {};
                Object.keys(field.label).forEach((k) => {
                    const v = field.label[k];
                    obj[k] = (typeof v === 'string') ? v.trim() : v;
                });
                normalizedLabel = obj;
            }
        }

        const cleaned = {
            id: field.id ? field.id.trim() : "",
            label: normalizedLabel,
            type: canonicalType,
            required: (canonicalType === "text" || canonicalType === "section") ? false : !!field.required
        };
        
        const type = cleaned.type;

        if (supportsPhasesConfig() && field.phase) {
            cleaned.phase = String(field.phase);
        }
        
        if (type === "number" || type === "counter" || type === "rating") {
            if (field.min !== undefined && field.min !== null && field.min !== "") {
                cleaned.min = Number(field.min);
            }
            if (field.max !== undefined && field.max !== null && field.max !== "") {
                cleaned.max = Number(field.max);
            }
            if (field.step !== undefined && field.step !== null && field.step !== "") {
                cleaned.step = Number(field.step);
            }
            const dStep = field.doubleStep !== undefined ? field.doubleStep : field.double_step;
            if (dStep !== undefined && dStep !== null && dStep !== "") {
                cleaned.doubleStep = Number(dStep);
            }
        }
        
        if (supportsPointsConfig() && (type === "number" || type === "counter" || type === "rating" || type === "checkbox")) {
            if (field.pointsPer !== undefined && field.pointsPer !== null && field.pointsPer !== "") {
                cleaned.pointsPer = Number(field.pointsPer);
            }
        }
        
        if (type === "section" || type === "text" || type === "image") {
            delete cleaned.min;
            delete cleaned.max;
            delete cleaned.step;
            delete cleaned.doubleStep;
            delete cleaned.pointsPer;
            delete cleaned.options;
        }
        
        if (type === "select") {
            cleaned.options = (field.options || []).map((opt) => {
                let normalizedOptLabel = "";
                if (opt.label !== undefined && opt.label !== null) {
                    if (typeof opt.label === 'string') {
                        normalizedOptLabel = opt.label.trim();
                    } else if (typeof opt.label === 'object') {
                        const o = {};
                        Object.keys(opt.label).forEach((k) => {
                            const v = opt.label[k];
                            o[k] = (typeof v === 'string') ? v.trim() : v;
                        });
                        normalizedOptLabel = o;
                    }
                }
                return {
                    label: normalizedOptLabel,
                    value: opt.value ? opt.value.trim() : "",
                    ...(supportsPointsConfig() ? { points: opt.points !== undefined && opt.points !== null ? Number(opt.points) : 0 } : {})
                };
            });
        }
        
        return cleaned;
    }

    function cleanConfigForEditor(config) {
        return {
            title: String(config.title ?? "").trim(),
            version: Number(config.version) || 1,
            fields: (config.fields || []).map(cleanFieldForEditor),
            analytics: config.analytics || []
        };
    }

    function refreshDuplicateWarning() {
        if (visualFieldsList && window.ObsidianscoutConfigDuplicates) {
            window.ObsidianscoutConfigDuplicates.renderDuplicateWarning(visualFieldsList, currentConfig);
        }
    }

    // ─────────────────────────────────────────────────────────────────
    // Utility helpers
    // ─────────────────────────────────────────────────────────────────

    function isValidJson(text) {
        try {
            JSON.parse(text);
            return true;
        } catch (error) {
            return false;
        }
    }

    function slugify(text) {
        if (!text) return "";
        return text.toString().toLowerCase().trim()
            .replace(/\s+/g, '-')
            .replace(/[^\w\-]+/g, '')
            .replace(/\-\-+/g, '-');
    }

    function shouldAutoUpdateId(field, currentId) {
        if (!currentId || currentId === "") return true;
        if (field._autoId && field._autoId === currentId) return true;
        return false;
    }

    function collectFieldIds(skipIndex = -1, skipField = null) {
        const fields = currentConfig.fields || [];
        return fields
            .filter((f, idx) => idx !== skipIndex && f !== skipField)
            .map(f => f.id)
            .filter(id => !!id);
    }

    function ensureUniqueSlug(base, existingSlugs) {
        let slug = base;
        let counter = 1;
        const set = new Set(existingSlugs);
        while (set.has(slug)) {
            slug = `${base}_${counter}`;
            counter++;
        }
        return slug;
    }

    function resolveFieldPhase(field) {
        if (field.phase) return field.phase;
        const id = (field.id || "").toLowerCase();
        if (id.startsWith("auto")) return "auto";
        if (id.startsWith("teleop") || id.startsWith("tele")) return "teleop";
        if (id.startsWith("endgame") || id.startsWith("end")) return "endgame";
        return "";
    }

    // Inject View-Only Styles dynamically
    const collabStyle = document.createElement('style');
    collabStyle.textContent = `
        .view-only-editor input,
        .view-only-editor select,
        .view-only-editor textarea,
        .view-only-editor button {
            pointer-events: none !important;
            opacity: 0.6 !important;
        }
        .collaboration-bar {
            display: flex;
            align-items: center;
            gap: 12px;
            background: hsla(210, 100%, 96%, 0.5);
            border: 1px solid hsla(210, 100%, 80%, 0.3);
            border-radius: var(--radius-sm);
            padding: 10px 16px;
            margin-top: 10px;
            font-size: 13px;
            color: var(--muted);
            font-weight: 500;
        }
        body.theme-dark .collaboration-bar {
            background: hsla(210, 30%, 15%, 0.3);
            border-color: hsla(210, 30%, 25%, 0.3);
            color: #a0aec0;
        }
        .pulse-dot {
            width: 8px;
            height: 8px;
            background-color: #2ecc71;
            border-radius: 50%;
            box-shadow: 0 0 0 0 rgba(46, 204, 113, 0.7);
            animation: pulse 1.6s infinite;
        }
        @keyframes pulse {
            0% {
                transform: scale(0.95);
                box-shadow: 0 0 0 0 rgba(46, 204, 113, 0.7);
            }
            70% {
                transform: scale(1);
                box-shadow: 0 0 0 8px rgba(46, 204, 113, 0);
            }
            100% {
                transform: scale(0.95);
                box-shadow: 0 0 0 0 rgba(46, 204, 113, 0);
            }
        }
        .collab-editors {
            display: flex;
            align-items: center;
            gap: 6px;
            margin-left: auto;
        }
        .collab-avatar {
            width: 26px;
            height: 26px;
            border-radius: 50%;
            background-color: var(--accent);
            color: var(--on-primary, #ffffff);
            font-weight: 700;
            font-size: 11px;
            display: flex;
            align-items: center;
            justify-content: center;
            border: 2px solid var(--surface);
            box-shadow: var(--shadow-sm);
            cursor: pointer;
            position: relative;
        }
        .shared-entry-item {
            cursor: pointer;
            padding: 10px 12px;
            border-radius: var(--radius-sm);
            border: 1px solid rgba(0,0,0,0.08);
            background: var(--surface);
            transition: all 0.2s ease;
        }
        .shared-entry-item:hover {
            border-color: var(--accent);
            background: rgba(0, 0, 0, 0.02);
        }
        .shared-entry-item.active {
            border-color: var(--accent) !important;
            background: rgba(106, 0, 255, 0.06) !important;
            box-shadow: 0 0 0 1px var(--accent);
        }
        body.theme-dark .shared-entry-item:hover {
            background: rgba(255, 255, 255, 0.02);
        }
        body.theme-dark .shared-entry-item.active {
            background: rgba(106, 0, 255, 0.12) !important;
        }
    `;
    document.head.appendChild(collabStyle);

    // Shared Alliance Data State
    let sharedEntries = [];
    let selectedSharedEntry = null;
    let activeDataTab = 'match'; // 'match', 'pit', 'qual'
    let searchFilter = "";
    let sharedConfigs = {};

    function initSharedDataSection() {
        const sharedDataCard = document.getElementById('shared-data-card');
        const sharedEntriesList = document.getElementById('shared-entries-list');
        const sharedSearchInput = document.getElementById('shared-search-input');
        const sharedEntryInspector = document.getElementById('shared-entry-inspector');
        const sharedEntryEmptyState = document.getElementById('shared-entry-empty-state');
        const sharedEntryEditorFormContainer = document.getElementById('shared-entry-editor-form-container');
        const btnDeleteSharedEntry = document.getElementById('btn-delete-shared-entry');
        const formEditSharedEntry = document.getElementById('form-edit-shared-entry');
        const sharedEntryFieldsContainer = document.getElementById('shared-entry-fields-container');
        const btnCancelSharedEntry = document.getElementById('btn-cancel-shared-entry');
        const sharedDataTabs = document.querySelectorAll('#shared-data-tabs .tab');

        if (!sharedDataCard) return;

        // Bind page-level tabs (Manage vs Shared Data)
        const pageTabs = document.querySelectorAll('#alliance-page-tabs .tab');
        const manageTabContent = document.getElementById('alliance-manage-tab-content');
        pageTabs.forEach(tab => {
            tab.addEventListener('click', () => {
                pageTabs.forEach(t => t.classList.remove('active'));
                tab.classList.add('active');
                if (tab.dataset.pageTab === 'manage') {
                    manageTabContent.classList.remove('hidden');
                    sharedDataCard.classList.add('hidden');
                } else {
                    manageTabContent.classList.add('hidden');
                    sharedDataCard.classList.remove('hidden');
                    loadSharedData();
                }
            });
        });

        // Bind tabs
        sharedDataTabs.forEach(tab => {
            tab.addEventListener('click', () => {
                sharedDataTabs.forEach(t => t.classList.remove('active'));
                tab.classList.add('active');
                activeDataTab = tab.dataset.dataTab;
                selectedSharedEntry = null;
                showEmptyState();
                loadSharedData();
            });
        });

        // Bind search
        sharedSearchInput?.addEventListener('input', (e) => {
            searchFilter = e.target.value.toLowerCase().trim();
            renderSharedEntriesList();
        });

        // Bind Cancel button
        btnCancelSharedEntry?.addEventListener('click', (e) => {
            e.preventDefault();
            selectedSharedEntry = null;
            showEmptyState();
            renderSharedEntriesList();
        });

        // Bind Delete button
        btnDeleteSharedEntry?.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!selectedSharedEntry) return;
            const targetType = activeDataTab === 'match' ? 'Match' : (activeDataTab === 'pit' ? 'Pit' : 'Qualitative');
            const targetLabel = selectedSharedEntry.targetTeamNumber ? `for Team ${selectedSharedEntry.targetTeamNumber}` : '';
            if (!await window.Obsidianscout.confirmDialog(`Are you sure you want to delete this shared ${targetType} entry ${targetLabel}?`, { danger: true })) return;

            try {
                let endpoint = `/api/scouting/${selectedSharedEntry.id}`;
                if (activeDataTab === 'pit') endpoint = `/api/pit-scouting/${selectedSharedEntry.id}`;
                else if (activeDataTab === 'qual') endpoint = `/api/qual-scouting/${selectedSharedEntry.id}`;

                await request(endpoint, { method: 'DELETE' });
                showToast("Entry deleted successfully", "success");
                selectedSharedEntry = null;
                showEmptyState();
                loadSharedData();
            } catch (err) {
                showToast("Failed to delete entry: " + err.message, "error");
            }
        });

        // Bind form submit (Save Changes)
        formEditSharedEntry?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const saveBtn = formEditSharedEntry.querySelector('button[type="submit"]');
            if (!selectedSharedEntry) {
                window.Obsidianscout?.setButtonLoading(saveBtn, false);
                return;
            }

            const config = sharedConfigs[activeDataTab];
            if (!config) {
                showToast("Configuration not loaded, cannot save changes", "error");
                window.Obsidianscout?.setButtonLoading(saveBtn, false);
                return;
            }

            const payload = buildSharedPayload(config.fields, formEditSharedEntry);
            if (!payload) {
                window.Obsidianscout?.setButtonLoading(saveBtn, false);
                return;
            }

            // Preserve eventKey, matchKey, matchNumber, targetTeamNumber
            payload.eventKey = selectedSharedEntry.eventKey;
            payload.targetTeamNumber = selectedSharedEntry.targetTeamNumber;
            if (activeDataTab !== 'pit') {
                payload.matchKey = selectedSharedEntry.matchKey;
                payload.matchNumber = selectedSharedEntry.matchNumber;
            }

            window.Obsidianscout?.setButtonLoading(saveBtn, true, "Saving...");

            try {
                let endpoint = `/api/scouting/${selectedSharedEntry.id}`;
                if (activeDataTab === 'pit') endpoint = `/api/pit-scouting/${selectedSharedEntry.id}`;
                else if (activeDataTab === 'qual') endpoint = `/api/qual-scouting/${selectedSharedEntry.id}`;

                const updated = await request(endpoint, {
                    method: 'PUT',
                    json: { data: payload }
                });

                showToast("Entry updated successfully", "success");
                
                // update local cached list entry and refresh
                const idx = sharedEntries.findIndex(x => x.id === selectedSharedEntry.id);
                if (idx !== -1) {
                    sharedEntries[idx] = updated;
                }
                selectedSharedEntry = updated;
                inspectEntry(updated);
                renderSharedEntriesList();
            } catch (err) {
                showToast("Failed to save entry: " + err.message, "error");
            } finally {
                window.Obsidianscout?.setButtonLoading(saveBtn, false);
            }
        });

        // Helper: show empty state
        function showEmptyState() {
            sharedEntryEmptyState.style.display = 'flex';
            sharedEntryEditorFormContainer.classList.add('hidden');
        }

        // Helper: inspect entry
        async function inspectEntry(entry) {
            sharedEntryEmptyState.style.display = 'none';
            sharedEntryEditorFormContainer.classList.remove('hidden');

            document.getElementById('shared-inspector-title').textContent = `Team ${entry.targetTeamNumber}`;
            let metaHtml = `Owner: Team ${entry.ownerTeamNumber} | Date: ${new Date(entry.createdAt).toLocaleString()}`;
            if (activeDataTab !== 'pit') {
                metaHtml = `Match: ${entry.matchNumber || entry.matchKey || '?'} | ` + metaHtml;
            }
            document.getElementById('shared-inspector-meta').innerHTML = metaHtml;

            // Permission check: alliance admin OR own-team admin OR submitter OR SUPERADMIN
            const isOwnTeamAdmin = entry.ownerTeamNumber === currentUser?.teamNumber && isAdmin(currentUser?.role);
            const isSubmitter = Boolean(
                entry.ownerTeamNumber === currentUser?.teamNumber &&
                entry.username &&
                currentUser?.username &&
                entry.username === currentUser.username
            );
            const hasEditPermission = isAllianceAdmin || isOwnTeamAdmin || isSubmitter;

            // Hide/show delete button based on permission
            if (hasEditPermission) {
                btnDeleteSharedEntry.style.display = 'block';
                formEditSharedEntry.querySelector('button[type="submit"]').style.display = 'block';
            } else {
                btnDeleteSharedEntry.style.display = 'none';
                formEditSharedEntry.querySelector('button[type="submit"]').style.display = 'none';
            }

            // Load config and build fields
            let config = sharedConfigs[activeDataTab];
            if (!config) {
                try {
                    let configKind = activeDataTab === 'match' ? 'game' : activeDataTab;
                    config = await request(`/api/alliances/${allianceId}/config/${configKind}`);
                    sharedConfigs[activeDataTab] = config;
                } catch (e) {
                    console.error("Failed to load config for inspection", e);
                    sharedEntryFieldsContainer.innerHTML = `<div class="notice error">Failed to load configuration</div>`;
                    return;
                }
            }

            // Build form fields
            sharedEntryFieldsContainer.innerHTML = "";
            const reserved = new Set(["eventKey", "matchKey", "matchNumber", "targetTeamNumber"]);
            const fields = config.fields || [];

            fields
                .filter(field => !reserved.has(field.id))
                .forEach(field => {
                    const node = buildSharedField(field);
                    if (node) {
                        sharedEntryFieldsContainer.appendChild(node);
                    }
                });

            // Populate form fields with current values
            applySharedEntryToForm(entry, fields, formEditSharedEntry);

            // Disable all fields if no permission
            const inputs = formEditSharedEntry.querySelectorAll("input, select, textarea, button");
            inputs.forEach(input => {
                if (input.type === 'submit') return;
                input.disabled = !hasEditPermission;
            });
        }

        // Render dynamic field
        function buildSharedField(field) {
            if (field.type === "section") {
                const sectionWrapper = document.createElement("div");
                sectionWrapper.className = "form-section";
                const h3 = document.createElement("h3");
                h3.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : (field.label || "");
                sectionWrapper.appendChild(h3);
                return sectionWrapper;
            }

            if (field.type === "checkbox") {
                const wrapper = document.createElement("div");
                wrapper.className = "field checkbox-field";

                const input = document.createElement("input");
                input.type = "checkbox";
                input.id = `shared-field-${field.id}`;
                input.name = field.id;
                if (field.required) {
                    input.required = true;
                }

                const label = document.createElement("label");
                label.htmlFor = `shared-field-${field.id}`;
                label.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : (field.label || "");

                wrapper.appendChild(input);
                wrapper.appendChild(label);
                return wrapper;
            }

            const wrapper = document.createElement("div");
            wrapper.className = "field";

            const label = document.createElement("label");
            label.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label;
            label.htmlFor = `shared-field-${field.id}`;

            let input;
            let actualInput = null;
            switch (field.type) {
                case "number":
                    input = document.createElement("input");
                    input.type = "number";
                    applySharedNumberBounds(input, field);
                    break;
                case "counter":
                    ({ wrapper: input, input: actualInput } = buildSharedCounter(field));
                    break;
                case "rating":
                    ({ wrapper: input, input: actualInput } = buildSharedRating(field));
                    break;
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
                    staticDisplay.className = "static-text-display";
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
                default:
                    input = document.createElement("input");
                    input.type = "text";
                    break;
            }

            const target = actualInput || input;
            if (target instanceof HTMLElement) {
                target.id = `shared-field-${field.id}`;
                target.name = field.id;
                if (field.required) {
                    target.required = true;
                }
            }

            wrapper.appendChild(label);
            wrapper.appendChild(input);
            return wrapper;
        }

        // Counter helper
        function buildSharedCounter(field) {
            const wrapper = document.createElement("div");
            wrapper.className = "counter";

            const step = field.step || 1;
            const doubleStep = field.doubleStep !== undefined ? field.doubleStep : field.double_step;
            const hasDoubleStep = doubleStep !== undefined && doubleStep !== null && Number(doubleStep) > 0;
            const dStep = hasDoubleStep ? Number(doubleStep) : null;

            const input = document.createElement("input");
            input.type = "number";
            input.value = field.min || 0;
            applySharedNumberBounds(input, field);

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
                    input.value = String(Math.max(Number(input.value || 0) - step, field.min || 0));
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

        // Rating helper
        function buildSharedRating(field) {
            const wrapper = document.createElement("div");
            wrapper.className = "rating";

            const input = document.createElement("input");
            input.type = "range";
            input.min = field.min || 1;
            input.max = field.max || 5;
            input.step = field.step || 1;
            input.value = input.min;

            const output = document.createElement("output");
            output.textContent = input.value;
            input.addEventListener("input", () => {
                output.textContent = input.value;
            });

            wrapper.appendChild(input);
            wrapper.appendChild(output);
            return { wrapper, input };
        }

        function applySharedNumberBounds(input, field) {
            if (field.min !== null && field.min !== undefined) input.min = field.min;
            if (field.max !== null && field.max !== undefined) input.max = field.max;
            if (field.step !== null && field.step !== undefined) input.step = field.step;
        }

        function applySharedEntryToForm(entry, fields, form) {
            if (!entry || !entry.data) return;
            fields.forEach((field) => {
                if (field.type === "section") return;
                const input = form.querySelector(`[name='${field.id}']`);
                if (!input) return;
                const value = entry.data[field.id];
                if (value === undefined || value === null) return;
                if (field.type === "checkbox") {
                    input.checked = Boolean(value);
                    return;
                }
                input.value = value;
                if (field.type === "rating") {
                    const output = input.parentElement?.querySelector("output");
                    if (output) output.textContent = input.value;
                }
            });
        }

        function buildSharedPayload(fields, form) {
            const payload = {};
            for (const field of fields) {
                if (field.type === 'section') continue;
                const input = form.querySelector(`[name='${field.id}']`);
                if (!input) continue;
                const value = readSharedFieldValue(field, input);
                const label = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? Obsidianscout.localize(field.label) : field.label;

                if (field.required && (value === null || value === "")) {
                    showToast(`Missing ${label}`, "error");
                    return null;
                }

                if (value !== null && value !== "") {
                    if (field.type === "number" || field.type === "counter" || field.type === "rating") {
                        const numVal = Number(value);
                        if (field.min !== null && field.min !== undefined && numVal < field.min) {
                            showToast(`${label} must be at least ${field.min}`, "error");
                            return null;
                        }
                        if (field.max !== null && field.max !== undefined && numVal > field.max) {
                            showToast(`${label} must be at most ${field.max}`, "error");
                            return null;
                        }
                    }
                    payload[field.id] = value;
                }
            }
            return payload;
        }

        function readSharedFieldValue(field, input) {
            if (field.type === "checkbox") return input.checked;
            if (field.type === "number" || field.type === "counter" || field.type === "rating") {
                return input.value === "" ? null : Number(input.value);
            }
            return input.value.trim();
        }

        async function loadSharedData() {
            if (!alliance) {
                sharedEntries = [];
                renderSharedEntriesList();
                return;
            }
            try {
                let endpoint = '/api/scouting?includePrescout=true&all=true';
                if (activeDataTab === 'pit') endpoint = '/api/pit-scouting?includePrescout=true&all=true';
                else if (activeDataTab === 'qual') endpoint = '/api/qual-scouting?includePrescout=true&all=true';

                const data = await request(endpoint);
                const allEntries = data || [];
                const memberTeams = new Set((alliance.members || []).map(m => m.teamNumber));

                // If alliance has an event key set, match by eventKey or member teams.
                // If no event key is set on alliance yet, match all entries submitted by member teams.
                if (alliance.eventKey) {
                    sharedEntries = allEntries.filter(e => e.eventKey === alliance.eventKey || memberTeams.has(e.ownerTeamNumber));
                } else {
                    sharedEntries = allEntries.filter(e => memberTeams.has(e.ownerTeamNumber));
                }
                renderSharedEntriesList();
            } catch (err) {
                console.error('Failed to load shared data:', err);
            }
        }

        function renderSharedEntriesList() {
            sharedEntriesList.innerHTML = "";
            const filtered = Obsidianscout.searchMatches(sharedEntries, searchFilter, {
                describe: (e) => {
                    const match = Obsidianscout.describeMatch(e) || { level: null, set: null, number: null, teams: [Number(e.targetTeamNumber)] };
                    return { ...match, teams: [...match.teams, Number(e.ownerTeamNumber)] };
                }
            });

            if (filtered.length === 0) {
                sharedEntriesList.innerHTML = `<div class="notice" style="text-align: center; padding: 12px; grid-column: 1 / -1;">No entries found</div>`;
                return;
            }

            filtered.forEach(entry => {
                const div = document.createElement('div');
                div.className = `shared-entry-item ${selectedSharedEntry && selectedSharedEntry.id === entry.id ? 'active' : ''}`;
                
                let title = `Team ${entry.targetTeamNumber}`;
                if (activeDataTab !== 'pit') {
                    title += ` - Match ${entry.matchNumber || entry.matchKey || '?'}`;
                }
                
                let warnIcon = "";
                if (entry.hasDiscrepancy) {
                    warnIcon = `<span style="color: #eab308; margin-left: 6px; font-weight: bold;" title="Discrepancy detected between partner teams: ${(entry.conflictingTeams || []).join(', ')}">⚠️</span>`;
                }

                div.innerHTML = `
                    <div style="font-weight: 600; font-size: 14px; display: flex; align-center: center;">${title}${warnIcon}</div>
                    <div style="font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; margin-top: 4px;">
                        <span>Owner: Team ${entry.ownerTeamNumber}</span>
                        <span>${new Date(entry.createdAt).toLocaleDateString()}</span>
                    </div>
                `;
                
                div.addEventListener('click', () => {
                    selectedSharedEntry = entry;
                    renderSharedEntriesList();
                    inspectEntry(entry);
                });
                
                sharedEntriesList.appendChild(div);
            });
        }

        // load data initially
        loadSharedData();
    }

    document.addEventListener('DOMContentLoaded', init);
})();
