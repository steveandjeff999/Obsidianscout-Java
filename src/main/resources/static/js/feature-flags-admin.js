/*
 * Dedicated Superadmin Feature Flags page (/feature-flags, #84).
 * Data: GET /api/admin/feature-flags/overview, PUT /api/admin/feature-flags/{key} (config/FeatureFlags.kt).
 */
(function () {
    function t(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }
    function esc(value) {
        return Obsidianscout.escapeHtml(value == null ? "" : String(value));
    }

    const STATES = ["off", "teams", "percent", "on"];
    const STATE_LABELS = {
        off: ["flags.state_off", "Off"],
        teams: ["flags.state_teams", "Some teams"],
        percent: ["flags.state_percent", "Percentage"],
        on: ["flags.state_on", "On"]
    };

    const appState = {
        flags: [],
        teams: [],
        buckets: {},
        drafts: {},
        expandedAffected: {},
        showDisabledForFlag: {},
        pickerQueries: {},
        activeTab: "flags"
    };

    function normProgram(program) {
        return String(program || "").toUpperCase() === "FTC" ? "FTC" : "FRC";
    }

    function teamId(teamNumber, program) {
        return `${normProgram(program)}:${Number(teamNumber)}`;
    }

    function teamLabel(teamNumber, program) {
        return `${normProgram(program)} ${Number(teamNumber)}`;
    }

    function sortTeams(list) {
        return list.slice().sort((a, b) => {
            const pa = normProgram(a.program);
            const pb = normProgram(b.program);
            if (pa !== pb) return pa.localeCompare(pb);
            return Number(a.teamNumber) - Number(b.teamNumber);
        });
    }

    function normalizeTeamList(list) {
        const seen = new Set();
        const out = [];
        (list || []).forEach((tm) => {
            const num = parseInt(tm.teamNumber, 10);
            if (!Number.isFinite(num) || num <= 0) return;
            const prog = normProgram(tm.program);
            const id = teamId(num, prog);
            if (seen.has(id)) return;
            seen.add(id);
            out.push({ teamNumber: num, program: prog });
        });
        return sortTeams(out);
    }

    function javaHashCode(str) {
        let h = 0;
        for (let i = 0; i < str.length; i++) {
            h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
        }
        return h;
    }

    function bucketFor(flagKey, teamNumber, program) {
        const prog = normProgram(program);
        const byFlag = appState.buckets[flagKey];
        const id = teamId(teamNumber, prog);
        if (byFlag && Object.prototype.hasOwnProperty.call(byFlag, id)) {
            return byFlag[id];
        }
        const hash = javaHashCode(`${flagKey}|${Number(teamNumber)}|${prog}`);
        return ((hash % 100) + 100) % 100;
    }

    function isEnabledForTeam(flagKey, draft, teamNumber, program) {
        const prog = normProgram(program);
        const num = Number(teamNumber);
        if (draft.state === "on") return { enabled: true, reason: "On" };
        if (draft.state === "off") return { enabled: false, reason: "Off" };
        if (draft.state === "teams") {
            const match = (draft.teams || []).some((tm) => Number(tm.teamNumber) === num && normProgram(tm.program) === prog);
            return { enabled: match, reason: match ? "Team list" : "Not listed" };
        }
        if (draft.state === "percent") {
            const b = bucketFor(flagKey, num, prog);
            const pct = Math.max(0, Math.min(100, Number(draft.percent) || 0));
            return { enabled: b < pct, reason: `Bucket #${b}`, bucket: b };
        }
        return { enabled: false, reason: "Off" };
    }

    function makeDraft(flag) {
        return {
            state: STATES.includes(flag.state) ? flag.state : "off",
            teams: normalizeTeamList(flag.teams),
            percent: Math.max(0, Math.min(100, Number(flag.percent) || 0))
        };
    }

    function isDirty(flag, draft) {
        if (!flag || !draft) return false;
        if (flag.state !== draft.state) return true;
        if ((Number(flag.percent) || 0) !== (Number(draft.percent) || 0)) return true;
        const savedTeams = normalizeTeamList(flag.teams);
        const draftTeams = normalizeTeamList(draft.teams);
        if (savedTeams.length !== draftTeams.length) return true;
        for (let i = 0; i < savedTeams.length; i++) {
            if (savedTeams[i].teamNumber !== draftTeams[i].teamNumber || savedTeams[i].program !== draftTeams[i].program) {
                return true;
            }
        }
        return false;
    }

    function parseManualTeamInput(text, defaultProgram) {
        const tokens = String(text || "").split(/[,\s]+/).filter(Boolean);
        const out = [];
        let pendingProg = normProgram(defaultProgram);
        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];
            if (/^frc$/i.test(tok)) {
                pendingProg = "FRC";
                continue;
            }
            if (/^ftc$/i.test(tok)) {
                pendingProg = "FTC";
                continue;
            }
            const n = parseInt(tok, 10);
            if (Number.isFinite(n) && n > 0) {
                out.push({ teamNumber: n, program: pendingProg });
                pendingProg = normProgram(defaultProgram);
            }
        }
        return out;
    }

    function allKnownAndReferencedTeams() {
        const map = new Map();
        (appState.teams || []).forEach((tm) => {
            const prog = normProgram(tm.program);
            map.set(teamId(tm.teamNumber, prog), {
                teamNumber: Number(tm.teamNumber),
                program: prog,
                userCount: Number(tm.userCount) || 0,
                registered: true
            });
        });
        Object.values(appState.drafts).forEach((draft) => {
            (draft.teams || []).forEach((tm) => {
                const prog = normProgram(tm.program);
                const id = teamId(tm.teamNumber, prog);
                if (!map.has(id)) {
                    map.set(id, {
                        teamNumber: Number(tm.teamNumber),
                        program: prog,
                        userCount: 0,
                        registered: false
                    });
                }
            });
        });
        return sortTeams(Array.from(map.values()));
    }

    function renderStats() {
        const el = document.getElementById("ff-stats");
        if (!el) return;
        const flags = appState.flags;
        const onCount = flags.filter((f) => f.state === "on").length;
        const partialCount = flags.filter((f) => f.state === "teams" || f.state === "percent").length;
        const offCount = flags.filter((f) => f.state === "off").length;
        el.innerHTML = `
            <div class="ff-stat"><div class="ff-stat-label">Total Flags</div><div class="ff-stat-value">${flags.length}</div></div>
            <div class="ff-stat"><div class="ff-stat-label">Fully On</div><div class="ff-stat-value">${onCount}</div></div>
            <div class="ff-stat"><div class="ff-stat-label">Partial Rollout</div><div class="ff-stat-value">${partialCount}</div></div>
            <div class="ff-stat"><div class="ff-stat-label">Off</div><div class="ff-stat-value">${offCount}</div></div>
            <div class="ff-stat"><div class="ff-stat-label">Registered Teams</div><div class="ff-stat-value">${appState.teams.length}</div></div>
        `;
    }

    function populateFilters() {
        const ownerSel = document.getElementById("ff-owner-filter");
        if (ownerSel) {
            const current = ownerSel.value;
            const owners = Array.from(new Set(appState.flags.map((f) => f.owner).filter(Boolean))).sort();
            ownerSel.innerHTML = `<option value="">All areas</option>` +
                owners.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join("");
            if (owners.includes(current)) ownerSel.value = current;
        }
        const flagSel = document.getElementById("ff-team-flag-filter");
        if (flagSel) {
            const current = flagSel.value;
            flagSel.innerHTML = `<option value="">All flags</option>` +
                appState.flags.map((f) => `<option value="${esc(f.key)}">${esc(f.key)}</option>`).join("");
            if (appState.flags.some((f) => f.key === current)) flagSel.value = current;
        }
    }

    function renderAffectedTeamsInner(flag, draft) {
        const registered = appState.teams || [];
        const regMap = new Map(registered.map((tm) => [teamId(tm.teamNumber, tm.program), tm]));
        const showDisabled = Boolean(appState.showDisabledForFlag[flag.key]);

        if (draft.state === "on") {
            const pills = registered.map((tm) =>
                `<span class="ff-team-pill enabled">${esc(teamLabel(tm.teamNumber, tm.program))}</span>`
            ).join("");
            return `
                <div class="notice" style="margin: 6px 0 0;">Enabled for all ${registered.length} registered teams (and any future teams).</div>
                <div class="ff-team-pills">${pills || `<span class="notice">No registered teams yet.</span>`}</div>
            `;
        }

        if (draft.state === "off") {
            return `<div class="notice" style="margin: 6px 0 0;">Disabled for all teams (0 of ${registered.length} registered teams).</div>`;
        }

        if (draft.state === "teams") {
            const selected = normalizeTeamList(draft.teams);
            const selectedSet = new Set(selected.map((tm) => teamId(tm.teamNumber, tm.program)));
            const enabledPills = selected.map((tm) => {
                const isReg = regMap.has(teamId(tm.teamNumber, tm.program));
                return `<span class="ff-team-pill enabled">${esc(teamLabel(tm.teamNumber, tm.program))}${isReg ? "" : ` <span class="ff-bucket">(unregistered)</span>`}</span>`;
            }).join("");
            const excluded = registered.filter((tm) => !selectedSet.has(teamId(tm.teamNumber, tm.program)));
            const disabledPills = excluded.map((tm) =>
                `<span class="ff-team-pill disabled">${esc(teamLabel(tm.teamNumber, tm.program))}</span>`
            ).join("");
            return `
                <div class="notice" style="margin: 6px 0 0;">
                    Enabled for ${selected.length} ${selected.length === 1 ? "team" : "teams"} in allowlist.
                    ${excluded.length ? `<button type="button" class="btn ghost small ff-toggle-disabled" data-key="${esc(flag.key)}" style="margin-left: 8px;">${showDisabled ? "Hide" : "Show"} ${excluded.length} not enabled</button>` : ""}
                </div>
                <div class="ff-team-pills">${enabledPills || `<span class="notice">No teams selected yet.</span>`}</div>
                ${showDisabled && excluded.length ? `<div class="ff-team-pills" style="margin-top: 8px;">${disabledPills}</div>` : ""}
            `;
        }

        // percent mode
        const pct = Math.max(0, Math.min(100, Number(draft.percent) || 0));
        const withBuckets = registered.map((tm) => {
            const b = bucketFor(flag.key, tm.teamNumber, tm.program);
            return { ...tm, bucket: b, enabled: b < pct };
        }).sort((a, b) => a.bucket - b.bucket || a.teamNumber - b.teamNumber);

        const enabledList = withBuckets.filter((tm) => tm.enabled);
        const disabledList = withBuckets.filter((tm) => !tm.enabled);
        const actualPct = registered.length ? Math.round((enabledList.length / registered.length) * 100) : 0;

        const enabledPills = enabledList.map((tm) =>
            `<span class="ff-team-pill enabled">${esc(teamLabel(tm.teamNumber, tm.program))} <span class="ff-bucket">#${tm.bucket}</span></span>`
        ).join("");
        const disabledPills = disabledList.map((tm) =>
            `<span class="ff-team-pill disabled">${esc(teamLabel(tm.teamNumber, tm.program))} <span class="ff-bucket">#${tm.bucket}</span></span>`
        ).join("");

        return `
            <div class="notice" style="margin: 6px 0 0;">
                <strong>${enabledList.length} of ${registered.length}</strong> registered teams enabled (${actualPct}% actual vs ${pct}% target).
                ${disabledList.length ? `<button type="button" class="btn ghost small ff-toggle-disabled" data-key="${esc(flag.key)}" style="margin-left: 8px;">${showDisabled ? "Hide" : "Show"} ${disabledList.length} excluded</button>` : ""}
            </div>
            <div class="ff-team-pills">${enabledPills || `<span class="notice">No registered teams in buckets 0–${Math.max(0, pct - 1)}.</span>`}</div>
            ${showDisabled && disabledList.length ? `<div class="ff-team-pills" style="margin-top: 8px;">${disabledPills}</div>` : ""}
        `;
    }

    function renderTeamsEditor(flag, draft) {
        const selected = normalizeTeamList(draft.teams);
        const selectedIds = new Set(selected.map((tm) => teamId(tm.teamNumber, tm.program)));
        const pickerQuery = (appState.pickerQueries[flag.key] || "").trim().toLowerCase();
        const filteredTeams = (appState.teams || []).filter((tm) => {
            if (!pickerQuery) return true;
            return teamLabel(tm.teamNumber, tm.program).toLowerCase().includes(pickerQuery) ||
                String(tm.teamNumber).includes(pickerQuery);
        });

        const chipsHtml = selected.length
            ? selected.map((tm) => `
                <span class="ff-chip">
                    ${esc(teamLabel(tm.teamNumber, tm.program))}
                    <button type="button" class="ff-chip-remove" data-team="${tm.teamNumber}" data-program="${esc(tm.program)}" aria-label="Remove ${esc(teamLabel(tm.teamNumber, tm.program))}">&times;</button>
                </span>`).join("")
            : `<span class="notice" style="margin: 0;">No teams selected.</span>`;

        const pickerHtml = filteredTeams.length
            ? filteredTeams.map((tm) => {
                const isSel = selectedIds.has(teamId(tm.teamNumber, tm.program));
                return `
                    <button type="button" class="ff-picker-item ${isSel ? "selected" : ""}" data-team="${tm.teamNumber}" data-program="${esc(tm.program)}">
                        <span>${esc(teamLabel(tm.teamNumber, tm.program))}</span>
                        <span class="ff-bucket">${tm.userCount}u ${isSel ? "✓" : "+"}</span>
                    </button>`;
            }).join("")
            : `<div class="notice" style="margin: 4px;">No matching registered teams.</div>`;

        return `
            <div class="ff-editor">
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;">
                    <strong>Allowed Teams (${selected.length})</strong>
                    ${selected.length ? `<button type="button" class="btn ghost small ff-clear-teams">Clear all</button>` : ""}
                </div>
                <div class="ff-chips">${chipsHtml}</div>
                <div style="margin-top: 10px;">
                    <input type="search" class="ff-picker-search" placeholder="Filter registered teams (e.g. 254, FTC)..." value="${esc(appState.pickerQueries[flag.key] || "")}" style="width: 100%;" />
                    <div class="ff-picker-grid">${pickerHtml}</div>
                </div>
                <div class="ff-manual-add">
                    <select class="ff-manual-program" aria-label="Program">
                        <option value="FRC">FRC</option>
                        <option value="FTC">FTC</option>
                    </select>
                    <input type="text" class="ff-manual-input" placeholder="Add team number(s), e.g. 254, 1678" style="flex: 1; min-width: 180px;" />
                    <button type="button" class="btn secondary small ff-manual-btn">Add</button>
                </div>
            </div>
        `;
    }

    function renderPercentEditor(flag, draft) {
        const pct = Math.max(0, Math.min(100, Number(draft.percent) || 0));
        return `
            <div class="ff-editor">
                <div class="ff-percent-row">
                    <input type="range" class="ff-percent-slider" min="0" max="100" step="1" value="${pct}" aria-label="Rollout percentage" />
                    <input type="number" class="ff-percent-num" min="0" max="100" step="1" value="${pct}" aria-label="Rollout percentage number" />
                    <span>%</span>
                    <div class="ff-presets">
                        <button type="button" class="btn ghost small ff-preset" data-pct="10">10%</button>
                        <button type="button" class="btn ghost small ff-preset" data-pct="25">25%</button>
                        <button type="button" class="btn ghost small ff-preset" data-pct="50">50%</button>
                        <button type="button" class="btn ghost small ff-preset" data-pct="75">75%</button>
                    </div>
                </div>
            </div>
        `;
    }

    function bindRowEvents(card, flag) {
        const key = flag.key;
        const draft = appState.drafts[key];

        card.querySelectorAll(".ff-seg-btn").forEach((btn) => {
            btn.addEventListener("click", () => {
                draft.state = btn.dataset.state;
                if (draft.state === "teams" || draft.state === "percent") {
                    appState.expandedAffected[key] = true;
                }
                rerenderFlagCard(key);
            });
        });

        card.querySelector(".ff-reset-btn")?.addEventListener("click", () => {
            appState.drafts[key] = makeDraft(flag);
            rerenderFlagCard(key);
        });

        card.querySelector(".ff-save-btn")?.addEventListener("click", async (e) => {
            const button = e.currentTarget;
            try {
                const updated = await Obsidianscout.request(`/api/admin/feature-flags/${encodeURIComponent(key)}`, {
                    method: "PUT",
                    json: {
                        state: draft.state,
                        teams: normalizeTeamList(draft.teams),
                        percent: Math.max(0, Math.min(100, Number(draft.percent) || 0))
                    },
                    button
                });
                const idx = appState.flags.findIndex((f) => f.key === key);
                if (idx !== -1) appState.flags[idx] = updated;
                appState.drafts[key] = makeDraft(updated);
                Obsidianscout.showToast(t("flags.saved", "Flag saved. Other servers pick it up within 30 seconds."), "success");
                renderStats();
                rerenderFlagCard(key);
                if (appState.activeTab === "teams") renderTeamsView();
                try {
                    const me = await Obsidianscout.getMe();
                    if (me && Obsidianscout.adjustNavForRole) Obsidianscout.adjustNavForRole(me);
                } catch (_) { /* ignore nav refresh errors */ }
            } catch (err) {
                Obsidianscout.showToast(err.message || t("flags.save_failed", "Could not save the flag"), "error");
            }
        });

        // Teams editor events
        card.querySelector(".ff-clear-teams")?.addEventListener("click", () => {
            draft.teams = [];
            rerenderFlagCard(key);
        });

        card.querySelectorAll(".ff-chip-remove").forEach((btn) => {
            btn.addEventListener("click", () => {
                const num = parseInt(btn.dataset.team, 10);
                const prog = normProgram(btn.dataset.program);
                draft.teams = (draft.teams || []).filter((tm) => !(Number(tm.teamNumber) === num && normProgram(tm.program) === prog));
                rerenderFlagCard(key);
            });
        });

        card.querySelector(".ff-picker-search")?.addEventListener("input", (e) => {
            appState.pickerQueries[key] = e.target.value;
            const pos = e.target.selectionStart;
            rerenderFlagCard(key);
            const nextInput = document.querySelector(`.ff-flag-card[data-key="${CSS.escape(key)}"] .ff-picker-search`);
            if (nextInput) {
                nextInput.focus();
                if (typeof pos === "number") nextInput.setSelectionRange(pos, pos);
            }
        });

        card.querySelectorAll(".ff-picker-item").forEach((btn) => {
            btn.addEventListener("click", () => {
                const num = parseInt(btn.dataset.team, 10);
                const prog = normProgram(btn.dataset.program);
                const exists = (draft.teams || []).some((tm) => Number(tm.teamNumber) === num && normProgram(tm.program) === prog);
                if (exists) {
                    draft.teams = draft.teams.filter((tm) => !(Number(tm.teamNumber) === num && normProgram(tm.program) === prog));
                } else {
                    draft.teams = normalizeTeamList([...(draft.teams || []), { teamNumber: num, program: prog }]);
                }
                rerenderFlagCard(key);
            });
        });

        const addManual = () => {
            const prog = card.querySelector(".ff-manual-program")?.value || "FRC";
            const input = card.querySelector(".ff-manual-input");
            const parsed = parseManualTeamInput(input?.value, prog);
            if (!parsed.length) return;
            draft.teams = normalizeTeamList([...(draft.teams || []), ...parsed]);
            if (input) input.value = "";
            rerenderFlagCard(key);
        };
        card.querySelector(".ff-manual-btn")?.addEventListener("click", addManual);
        card.querySelector(".ff-manual-input")?.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                addManual();
            }
        });

        // Percent editor events (live update without full card rebuild while dragging)
        const slider = card.querySelector(".ff-percent-slider");
        const numInput = card.querySelector(".ff-percent-num");
        const updatePercentLive = (val) => {
            const clamped = Math.max(0, Math.min(100, parseInt(val, 10) || 0));
            draft.percent = clamped;
            if (slider && Number(slider.value) !== clamped) slider.value = String(clamped);
            if (numInput && Number(numInput.value) !== clamped) numInput.value = String(clamped);
            const affectedBody = card.querySelector(".ff-affected-body");
            if (affectedBody) {
                affectedBody.innerHTML = renderAffectedTeamsInner(flag, draft);
                bindAffectedToggle(card, flag);
            }
            const dirty = isDirty(flag, draft);
            card.classList.toggle("dirty", dirty);
            const dirtyBadge = card.querySelector(".dirty-badge");
            if (dirtyBadge) dirtyBadge.classList.toggle("hidden", !dirty);
        };
        slider?.addEventListener("input", (e) => updatePercentLive(e.target.value));
        numInput?.addEventListener("input", (e) => updatePercentLive(e.target.value));
        card.querySelectorAll(".ff-preset").forEach((btn) => {
            btn.addEventListener("click", () => updatePercentLive(btn.dataset.pct));
        });

        // Affected teams collapse toggle
        card.querySelector(".ff-affected-toggle")?.addEventListener("click", () => {
            appState.expandedAffected[key] = !isAffectedExpanded(key, draft);
            rerenderFlagCard(key);
        });
        bindAffectedToggle(card, flag);
    }

    function bindAffectedToggle(card, flag) {
        card.querySelector(".ff-toggle-disabled")?.addEventListener("click", () => {
            appState.showDisabledForFlag[flag.key] = !appState.showDisabledForFlag[flag.key];
            const affectedBody = card.querySelector(".ff-affected-body");
            if (affectedBody) {
                affectedBody.innerHTML = renderAffectedTeamsInner(flag, appState.drafts[flag.key]);
                bindAffectedToggle(card, flag);
            }
        });
    }

    function isAffectedExpanded(key, draft) {
        if (Object.prototype.hasOwnProperty.call(appState.expandedAffected, key)) {
            return appState.expandedAffected[key];
        }
        return draft.state === "teams" || draft.state === "percent";
    }

    function buildFlagCardHtml(flag) {
        const draft = appState.drafts[flag.key] || makeDraft(flag);
        appState.drafts[flag.key] = draft;
        const dirty = isDirty(flag, draft);
        const stateLabel = t(STATE_LABELS[draft.state]?.[0] || "", STATE_LABELS[draft.state]?.[1] || draft.state);
        const updated = flag.updatedAt
            ? `${esc(t("flags.updated_by", "Changed by"))} ${esc(flag.updatedBy || "?")}, ${esc(new Date(flag.updatedAt).toLocaleString())}`
            : esc(t("flags.default_note", "Using the built-in default"));

        const segHtml = STATES.map((s) => `
            <button type="button" class="ff-seg-btn ${draft.state === s ? "active" : ""}" data-state="${s}">
                ${esc(t(STATE_LABELS[s][0], STATE_LABELS[s][1]))}
            </button>`).join("");

        let editorHtml = "";
        if (draft.state === "teams") editorHtml = renderTeamsEditor(flag, draft);
        else if (draft.state === "percent") editorHtml = renderPercentEditor(flag, draft);

        const expanded = isAffectedExpanded(flag.key, draft);

        return `
            <div class="ff-flag-card ${dirty ? "dirty" : ""}" data-key="${esc(flag.key)}">
                <div class="ff-flag-top">
                    <div class="ff-flag-meta">
                        <div class="ff-flag-title-row">
                            <code class="ff-key">${esc(flag.key)}</code>
                            <span class="ff-badge">${esc(flag.owner)}</span>
                            <span class="ff-badge state-${esc(draft.state)}">${esc(stateLabel)}${draft.state === "percent" ? ` (${draft.percent}%)` : ""}</span>
                            <span class="ff-badge dirty-badge ${dirty ? "" : "hidden"}">Unsaved changes</span>
                        </div>
                        <div style="margin-top: 6px;">${esc(flag.description)}</div>
                        <div style="font-size: 12px; color: var(--muted); margin-top: 6px;">
                            ${esc(t("flags.default", "Default"))}: ${esc(t(STATE_LABELS[flag.defaultState]?.[0] || "", flag.defaultState))} · ${updated}
                        </div>
                    </div>
                    <div class="ff-controls">
                        <div class="ff-segmented" role="group" aria-label="Rollout state">${segHtml}</div>
                        <div class="ff-actions-row">
                            ${dirty ? `<button type="button" class="btn ghost small ff-reset-btn">Reset</button>` : ""}
                            <button type="button" class="btn small ff-save-btn">${esc(t("flags.save", "Save"))}</button>
                        </div>
                    </div>
                </div>
                ${editorHtml}
                <div class="ff-affected">
                    <div class="ff-affected-head">
                        <strong style="font-size: 13px;">Affected Teams</strong>
                        <button type="button" class="btn ghost small ff-affected-toggle">${expanded ? "Collapse" : "Show teams"}</button>
                    </div>
                    <div class="ff-affected-body ${expanded ? "" : "hidden"}">
                        ${expanded ? renderAffectedTeamsInner(flag, draft) : ""}
                    </div>
                </div>
            </div>
        `;
    }

    function rerenderFlagCard(key) {
        const flag = appState.flags.find((f) => f.key === key);
        const existing = document.querySelector(`.ff-flag-card[data-key="${CSS.escape(key)}"]`);
        if (!flag || !existing) return;
        const wrapper = document.createElement("div");
        wrapper.innerHTML = buildFlagCardHtml(flag);
        const nextCard = wrapper.firstElementChild;
        existing.replaceWith(nextCard);
        bindRowEvents(nextCard, flag);
    }

    function renderFlagsView() {
        const container = document.getElementById("feature-flags-list");
        if (!container) return;
        const query = (document.getElementById("ff-flag-search")?.value || "").trim().toLowerCase();
        const owner = document.getElementById("ff-owner-filter")?.value || "";
        const stateFilter = document.getElementById("ff-state-filter")?.value || "";

        const filtered = appState.flags.filter((flag) => {
            if (owner && flag.owner !== owner) return false;
            const draftState = (appState.drafts[flag.key]?.state) || flag.state;
            if (stateFilter && draftState !== stateFilter) return false;
            if (query && !flag.key.toLowerCase().includes(query) && !flag.description.toLowerCase().includes(query)) return false;
            return true;
        });

        if (!filtered.length) {
            container.innerHTML = `<p class="notice">${esc(t("flags.none", "No flags match the current filter."))}</p>`;
            return;
        }
        container.innerHTML = filtered.map(buildFlagCardHtml).join("");
        container.querySelectorAll(".ff-flag-card").forEach((card) => {
            const flag = appState.flags.find((f) => f.key === card.dataset.key);
            if (flag) bindRowEvents(card, flag);
        });
    }

    function renderTeamsView() {
        const container = document.getElementById("feature-flags-teams-view");
        if (!container) return;
        const query = (document.getElementById("ff-team-search")?.value || "").trim().toLowerCase();
        const progFilter = document.getElementById("ff-program-filter")?.value || "";
        const flagFilter = document.getElementById("ff-team-flag-filter")?.value || "";

        const teams = allKnownAndReferencedTeams().filter((tm) => {
            if (progFilter && tm.program !== progFilter) return false;
            if (query) {
                const label = teamLabel(tm.teamNumber, tm.program).toLowerCase();
                if (!label.includes(query) && !String(tm.teamNumber).includes(query)) return false;
            }
            return true;
        });

        if (!teams.length) {
            container.innerHTML = `<p class="notice">No teams match the current filter.</p>`;
            return;
        }

        const targetFlags = flagFilter
            ? appState.flags.filter((f) => f.key === flagFilter)
            : appState.flags;

        container.innerHTML = teams.map((tm) => {
            const enabled = [];
            const disabled = [];
            targetFlags.forEach((flag) => {
                const draft = appState.drafts[flag.key] || makeDraft(flag);
                const res = isEnabledForTeam(flag.key, draft, tm.teamNumber, tm.program);
                const item = { flag, reason: res.reason };
                if (res.enabled) enabled.push(item);
                else disabled.push(item);
            });

            const enabledPills = enabled.map(({ flag, reason }) =>
                `<span class="ff-team-pill enabled"><code>${esc(flag.key)}</code> <span class="ff-bucket">${esc(reason)}</span></span>`
            ).join("");
            const disabledPills = disabled.map(({ flag, reason }) =>
                `<span class="ff-team-pill disabled"><code>${esc(flag.key)}</code> <span class="ff-bucket">${esc(reason)}</span></span>`
            ).join("");

            return `
                <div class="ff-team-card">
                    <div class="ff-team-card-head">
                        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                            <strong style="font-size: 16px;">${esc(teamLabel(tm.teamNumber, tm.program))}</strong>
                            <span class="ff-badge">${tm.registered ? `${tm.userCount} ${tm.userCount === 1 ? "user" : "users"}` : "Unregistered (in allowlist)"}</span>
                        </div>
                        <span class="ff-badge state-${enabled.length === targetFlags.length ? "on" : enabled.length === 0 ? "off" : "percent"}">
                            ${enabled.length} / ${targetFlags.length} features enabled
                        </span>
                    </div>
                    <div class="ff-team-pills">${enabledPills || `<span class="notice">No features enabled.</span>`}</div>
                    ${disabled.length ? `<details style="margin-top: 8px;"><summary style="cursor: pointer; font-size: 12px; color: var(--muted);">Disabled (${disabled.length})</summary><div class="ff-team-pills">${disabledPills}</div></details>` : ""}
                </div>
            `;
        }).join("");
    }

    function switchTab(tab) {
        appState.activeTab = tab;
        const isFlags = tab === "flags";
        document.getElementById("ff-tab-flags")?.classList.toggle("active", isFlags);
        document.getElementById("ff-tab-teams")?.classList.toggle("active", !isFlags);
        document.getElementById("ff-tab-flags")?.setAttribute("aria-selected", String(isFlags));
        document.getElementById("ff-tab-teams")?.setAttribute("aria-selected", String(!isFlags));
        document.getElementById("ff-view-flags")?.classList.toggle("hidden", !isFlags);
        document.getElementById("ff-view-teams")?.classList.toggle("hidden", isFlags);
        if (isFlags) renderFlagsView();
        else renderTeamsView();
    }

    async function load() {
        const container = document.getElementById("feature-flags-list");
        if (!container) return;
        try {
            const overview = await Obsidianscout.request("/api/admin/feature-flags/overview");
            appState.flags = Array.isArray(overview?.flags) ? overview.flags : [];
            appState.teams = Array.isArray(overview?.teams) ? overview.teams : [];
            appState.buckets = overview?.buckets || {};
            appState.flags.forEach((f) => {
                if (!appState.drafts[f.key]) appState.drafts[f.key] = makeDraft(f);
            });
            renderStats();
            populateFilters();
            if (appState.activeTab === "flags") renderFlagsView();
            else renderTeamsView();
        } catch (err) {
            if (err && err.status === 403) {
                document.getElementById("ff-panel")?.classList.add("hidden");
                document.getElementById("superadmin-locked")?.classList.remove("hidden");
                return;
            }
            container.innerHTML = `<p class="notice">${esc(err.message || t("flags.load_failed", "Could not load flags"))}</p>`;
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        document.getElementById("ff-tab-flags")?.addEventListener("click", () => switchTab("flags"));
        document.getElementById("ff-tab-teams")?.addEventListener("click", () => switchTab("teams"));
        document.getElementById("ff-refresh")?.addEventListener("click", () => {
            appState.drafts = {};
            load();
        });
        document.getElementById("ff-flag-search")?.addEventListener("input", renderFlagsView);
        document.getElementById("ff-owner-filter")?.addEventListener("change", renderFlagsView);
        document.getElementById("ff-state-filter")?.addEventListener("change", renderFlagsView);
        document.getElementById("ff-team-search")?.addEventListener("input", renderTeamsView);
        document.getElementById("ff-program-filter")?.addEventListener("change", renderTeamsView);
        document.getElementById("ff-team-flag-filter")?.addEventListener("change", renderTeamsView);

        const start = async () => {
            if (!(window.Obsidianscout && Obsidianscout.request && Obsidianscout.requireAuth)) {
                setTimeout(start, 100);
                return;
            }
            const me = await Obsidianscout.requireAuth();
            if (!me) return;
            if (me.role !== "SUPERADMIN") {
                document.getElementById("ff-panel")?.classList.add("hidden");
                document.getElementById("superadmin-locked")?.classList.remove("hidden");
                return;
            }
            load();
        };
        start();
    });
})();
