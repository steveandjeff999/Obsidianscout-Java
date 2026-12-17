let currentPredictions = [];
let currentUser = null;
let appSettings = null;

function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}
// Team render loops name their item `t`, which shadows the helper above; use this alias inside them.
const translateText = t;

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

    // Modal close listeners
    const modal = document.getElementById("predictor-modal");
    const closeBtn = document.getElementById("modal-close-btn");
    if (modal && closeBtn) {
        closeBtn.addEventListener("click", () => modal.classList.remove("active"));
        modal.addEventListener("click", (e) => {
            if (e.target === modal) modal.classList.remove("active");
        });
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && modal.classList.contains("active")) {
                modal.classList.remove("active");
            }
        });
    }

    await loadEvents();

    // Every refresh recalculates the whole event, so these stay well apart.
    Obsidianscout.liveRefresh(["scouting", "schedule", "rankings"], async () => {
        if (document.getElementById("event-select")?.value) await fetchPredictions();
    }, {
        minIntervalMs: 30000,
        eventKey: () => document.getElementById("event-select")?.value || ""
    });
});

async function loadEvents() {
    const eventSelect = document.getElementById("event-select");
    if (!eventSelect) return;

    try {
        const settingsResponse = await Obsidianscout.request("/api/settings");
        appSettings = settingsResponse.settings;

        const isFtc = (window.Obsidianscout && typeof Obsidianscout.getProgram === 'function')
            ? Obsidianscout.getProgram() === "FTC"
            : (appSettings && appSettings.program === "FTC");

        if (isFtc) {
            const noticeEl = document.querySelector(".notice[data-i18n='event_predictor.notice']");
            if (noticeEl) {
                noticeEl.textContent = t('event_predictor.notice_ftc', "Select an event to calculate and display predictions for all scheduled matches based on scouted data or FTC Scout OPR.");
            }
        }

        const effectiveUseEpa = !isFtc && appSettings.useStatboticsEpa;
        const effectiveUsexP = !isFtc && (appSettings.useMatch13xP ?? appSettings.useMatch13Exp);
        const effectiveUseOpr = appSettings.useTbaOpr;

        const datasourceSelect = document.getElementById("datasource-select");
        if (datasourceSelect) {
            if (!effectiveUseEpa) {
                const optEpa = datasourceSelect.querySelector('option[value="epa"]');
                if (optEpa) optEpa.remove();
            }
            if (!effectiveUsexP) {
                const optxP = datasourceSelect.querySelector('option[value="xP"]');
                if (optxP) optxP.remove();
            }
            if (!effectiveUseOpr) {
                const optOpr = datasourceSelect.querySelector('option[value="opr"]');
                if (optOpr) optOpr.remove();
            } else if (isFtc) {
                const optOpr = datasourceSelect.querySelector('option[value="opr"]');
                if (optOpr) optOpr.textContent = t('predictor.ftcscout_opr', "FTC Scout OPR");
            }
            const activeCount = (effectiveUseEpa ? 1 : 0) + (effectiveUsexP ? 1 : 0) + (effectiveUseOpr ? 1 : 0);
            const optAll = datasourceSelect.querySelector('option[value="all"]');
            if (activeCount === 0) {
                if (optAll) optAll.remove();
            } else if (optAll) {
                optAll.textContent = t('predictor.all_sources', "All Sources");
            }
        }

        // Apply initial visibility & labels to modal DOM elements
        const modalEpaComp = document.getElementById("modal-epa-comparison");
        const modalEpaCard = document.getElementById("modal-spotlight-epa-card");
        if (modalEpaComp) modalEpaComp.style.display = effectiveUseEpa ? "" : "none";
        if (modalEpaCard) modalEpaCard.style.display = effectiveUseEpa ? "" : "none";

        const modalxPComp = document.getElementById("modal-xP-comparison");
        const modalxPCard = document.getElementById("modal-spotlight-xP-card");
        if (modalxPComp) modalxPComp.style.display = effectiveUsexP ? "" : "none";
        if (modalxPCard) modalxPCard.style.display = effectiveUsexP ? "" : "none";

        const modalOprComp = document.getElementById("modal-opr-comparison");
        const modalOprCard = document.getElementById("modal-spotlight-opr-card");
        if (modalOprComp) {
            modalOprComp.style.display = effectiveUseOpr ? "" : "none";
            const modalOprTitle = modalOprComp.querySelector(".comp-bar-label span:nth-child(2)");
            if (modalOprTitle) {
                modalOprTitle.textContent = isFtc ? t('predictor.ftcscout_opr', "FTC Scout OPR") : t('alliance-selection.tba_opr', "TBA OPR");
            }
        }
        if (modalOprCard) {
            modalOprCard.style.display = effectiveUseOpr ? "" : "none";
            const modalOprCardTitle = modalOprCard.querySelector(".winner-spotlight-title");
            if (modalOprCardTitle && isFtc) {
                modalOprCardTitle.textContent = "FTC Scout OPR Prediction";
            }
            const modalOprCardSubtext = modalOprCard.querySelector(".winner-subtext");
            if (modalOprCardSubtext && isFtc) {
                modalOprCardSubtext.textContent = "No FTC Scout OPR data synced";
            }
        }

        const events = await Obsidianscout.request("/api/events?cached=1");
        
        eventSelect.innerHTML = '<option value="">-- Select an Event --</option>';
        if (events.length === 0) {
            eventSelect.innerHTML = '<option value="">No events synced in database</option>';
            return;
        }

        events.forEach((event) => {
            const opt = document.createElement("option");
            opt.value = event.eventKey;
            opt.textContent = `${event.name} (${event.eventKey.toUpperCase()})`;
            eventSelect.appendChild(opt);
        });

        // Set up event listeners
        eventSelect.addEventListener("change", fetchPredictions);
        document.getElementById("datasource-select").addEventListener("change", renderPredictionsList);
        document.getElementById("force-prescout").addEventListener("change", fetchPredictions);
        document.getElementById("search-input").addEventListener("input", renderPredictionsList);

    } catch (error) {
        console.error("Failed to load events:", error);
        Obsidianscout.showToast("Failed to load events: " + error.message, "error");
    }
}

async function fetchPredictions() {
    const eventSelect = document.getElementById("event-select");
    const emptyState = document.getElementById("predictor-empty-state");
    const predictionsCard = document.getElementById("predictions-card");
    const tbody = document.getElementById("predictions-tbody");
    const loadingState = document.getElementById("predictor-loading-state");
    const loadingText = document.getElementById("predictor-loading-text");

    const eventKey = eventSelect.value;
    if (!eventKey) {
        emptyState.classList.remove("hidden");
        predictionsCard.classList.add("hidden");
        if (loadingState) loadingState.classList.add("hidden");
        currentPredictions = [];
        return;
    }

    const quiet = Obsidianscout.isQuietRefresh();
    try {
        if (!quiet) {
            emptyState.classList.add("hidden");
            predictionsCard.classList.add("hidden");
        }

        if (loadingState && loadingText && !quiet) {
            const datasourceSelect = document.getElementById("datasource-select");
            const selectedSource = datasourceSelect ? datasourceSelect.value : "scouted";
            if (selectedSource === "epa" || selectedSource === "opr") {
                loadingText.textContent = t("event_predictor.fetching", "Fetching data from API...");
            } else {
                loadingText.textContent = t("event_predictor.calculating", "Calculating predictions for all matches...");
            }
            loadingState.classList.remove("hidden");
        }

        const forcePrescout = document.getElementById("force-prescout").checked;
        const predictions = await Obsidianscout.request(`/api/matches/predict-all?eventKey=${eventKey}&usePrescout=${forcePrescout}`);
        currentPredictions = predictions;

        if (loadingState) loadingState.classList.add("hidden");
        predictionsCard.classList.remove("hidden");
        renderPredictionsList();

    } catch (error) {
        if (quiet) throw error;
        console.error("Failed to fetch predictions:", error);
        if (loadingState) loadingState.classList.add("hidden");
        predictionsCard.classList.add("hidden");
        emptyState.classList.remove("hidden");
        Obsidianscout.showToast(error.message || "Failed to calculate predictions", "error");
    }
}

function renderPredictionsList() {
    const tbody = document.getElementById("predictions-tbody");
    const countBadge = document.getElementById("predictions-count");
    const model = document.getElementById("datasource-select").value;
    const searchQuery = document.getElementById("search-input").value.trim().toLowerCase();

    if (!tbody || currentPredictions.length === 0) {
        return;
    }

    const filtered = currentPredictions.filter(match => {
        if (!searchQuery) return true;

        // Match label check
        if (match.label.toLowerCase().includes(searchQuery)) return true;

        // Team numbers check
        const redTeams = match.redAlliance.teams.map(t => t.teamNumber.toString());
        const blueTeams = match.blueAlliance.teams.map(t => t.teamNumber.toString());
        
        return redTeams.some(num => num.includes(searchQuery)) || 
               blueTeams.some(num => num.includes(searchQuery));
    });

    countBadge.textContent = `${filtered.length} matches`;

    if (filtered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 24px;">
            No matches found matching search criteria.
        </td></tr>`;
        return;
    }

    tbody.innerHTML = "";
    filtered.forEach(match => {
        const row = document.createElement("tr");

        // 1. Match Label cell
        const matchCell = document.createElement("td");
        const matchLink = document.createElement("a");
        matchLink.href = "#";
        matchLink.className = "match-link";
        matchLink.innerHTML = `${match.label} <span style="font-size: 0.75rem; font-weight: normal; text-decoration: none;"><span class="material-symbols-outlined">search</span></span>`;
        matchLink.addEventListener("click", (e) => {
            e.preventDefault();
            openPredictorModal(match.matchKey, match.label);
        });
        matchCell.appendChild(matchLink);

        // Helper to format teams list
        const buildAllianceTeamsHtml = (allianceTeams, color) => {
            const badges = allianceTeams.map(t => {
                const teamNum = t.teamNumber;
                return `<span class="alliance-badge ${color}" title="${t.nickname || ''}">${teamNum}</span>`;
            }).join(" ");
            return `<div class="alliance-teams-list">${badges}</div>`;
        };

        // 2. Red Alliance cell
        const redCell = document.createElement("td");
        redCell.className = "alliance-teams";
        redCell.innerHTML = buildAllianceTeamsHtml(match.redAlliance.teams, "red");

        // 3. Blue Alliance cell
        const blueCell = document.createElement("td");
        blueCell.className = "alliance-teams";
        blueCell.innerHTML = buildAllianceTeamsHtml(match.blueAlliance.teams, "blue");

        // 4. Predicted Winner and 5. Details
        const winnerCell = document.createElement("td");
        const detailsCell = document.createElement("td");
        detailsCell.className = "col-prediction-details";

        let winnerBadgeHtml = "";
        let detailsHtml = "";

        if (model === "all") {
            let redVotes = 0;
            let blueVotes = 0;

            const isFtc = (window.Obsidianscout && typeof Obsidianscout.getProgram === 'function')
                ? Obsidianscout.getProgram() === "FTC"
                : (appSettings && appSettings.program === "FTC");
            const effectiveUseEpa = !isFtc && appSettings && appSettings.useStatboticsEpa;
            const effectiveUsexP = !isFtc && appSettings && (appSettings.useMatch13xP ?? appSettings.useMatch13Exp);
            const effectiveUseOpr = appSettings && appSettings.useTbaOpr;

            const redScouted = match.redAlliance.totalScoutedScore;
            const blueScouted = match.blueAlliance.totalScoutedScore;
            if (redScouted > 0 || blueScouted > 0) {
                if (redScouted > blueScouted) redVotes++;
                else if (blueScouted > redScouted) blueVotes++;
            }

            const redEpa = match.redAlliance.totalEpa;
            const blueEpa = match.blueAlliance.totalEpa;
            if (effectiveUseEpa && (redEpa > 0 || blueEpa > 0)) {
                if (redEpa > blueEpa) redVotes++;
                else if (blueEpa > redEpa) blueVotes++;
            }

            const redxP = match.redAlliance.totalxP ?? match.redAlliance.totalExp ?? 0;
            const bluexP = match.blueAlliance.totalxP ?? match.blueAlliance.totalExp ?? 0;
            if (effectiveUsexP && (redxP > 0 || bluexP > 0)) {
                if (redxP > bluexP) redVotes++;
                else if (bluexP > redxP) blueVotes++;
            }

            const redOpr = match.redAlliance.totalOpr;
            const blueOpr = match.blueAlliance.totalOpr;
            if (effectiveUseOpr && (redOpr > 0 || blueOpr > 0)) {
                if (redOpr > blueOpr) redVotes++;
                else if (blueOpr > redOpr) blueVotes++;
            }

            if (redVotes === 0 && blueVotes === 0) {
                winnerBadgeHtml = `<span class="winner-badge draw-win">No Data</span>`;
                detailsHtml = `<span class="diff-text">Insufficient data to predict</span>`;
            } else {
                if (redVotes > blueVotes) {
                    winnerBadgeHtml = `<span class="winner-badge red-win">Red (${redVotes}/${redVotes + blueVotes})</span>`;
                } else if (blueVotes > redVotes) {
                    winnerBadgeHtml = `<span class="winner-badge blue-win">Blue (${blueVotes}/${redVotes + blueVotes})</span>`;
                } else {
                    winnerBadgeHtml = `<span class="winner-badge draw-win">Split / Tie</span>`;
                }

                let epaRowHtml = "";
                if (effectiveUseEpa) {
                    epaRowHtml = `
                        <div class="score-row" style="font-size: 0.75rem;">
                            <span style="color: var(--warning); font-weight: 500;">EPA:</span>
                            <span style="font-weight: 600; color: var(--ink);">R ${redEpa.toFixed(1)} - B ${blueEpa.toFixed(1)}</span>
                        </div>
                    `;
                }

                let xPRowHtml = "";
                if (effectiveUsexP) {
                    xPRowHtml = `
                        <div class="score-row" style="font-size: 0.75rem;">
                            <span style="color: var(--success); font-weight: 500;">xP:</span>
                            <span style="font-weight: 600; color: var(--ink);">R ${redxP.toFixed(1)} - B ${bluexP.toFixed(1)}</span>
                        </div>
                    `;
                }

                let oprRowHtml = "";
                if (effectiveUseOpr) {
                    oprRowHtml = `
                        <div class="score-row" style="font-size: 0.75rem;">
                            <span style="color: var(--alliance-blue); font-weight: 500;">${isFtc ? 'FTC OPR:' : 'OPR:'}</span>
                            <span style="font-weight: 600; color: var(--ink);">R ${redOpr.toFixed(1)} - B ${blueOpr.toFixed(1)}</span>
                        </div>
                    `;
                }

                detailsHtml = `
                    <div class="score-comp">
                        <div class="score-row" style="font-size: 0.75rem;">
                            <span style="color: var(--alliance-red); font-weight: 500;">Scouted:</span>
                            <span style="font-weight: 600; color: var(--ink);">R ${redScouted.toFixed(1)} - B ${blueScouted.toFixed(1)}</span>
                        </div>
                        ${epaRowHtml}
                        ${xPRowHtml}
                        ${oprRowHtml}
                    </div>
                `;
            }
        } else {
            let redScore = 0;
            let blueScore = 0;
            let unit = "pts";

            if (model === "scouted") {
                redScore = match.redAlliance.totalScoutedScore;
                blueScore = match.blueAlliance.totalScoutedScore;
                unit = "pts";
            } else if (model === "epa") {
                redScore = match.redAlliance.totalEpa;
                blueScore = match.blueAlliance.totalEpa;
                unit = "EPA";
            } else if (model === "xP" || model === "exp") {
                redScore = match.redAlliance.totalxP ?? match.redAlliance.totalExp;
                blueScore = match.blueAlliance.totalxP ?? match.blueAlliance.totalExp;
                unit = "xP";
            } else if (model === "opr") {
                redScore = match.redAlliance.totalOpr;
                blueScore = match.blueAlliance.totalOpr;
                unit = "OPR";
            }

            const diff = Math.abs(redScore - blueScore);

            if (redScore === 0 && blueScore === 0) {
                winnerBadgeHtml = `<span class="winner-badge draw-win">No Data</span>`;
                detailsHtml = `<span class="diff-text">Insufficient data to predict</span>`;
            } else {
                if (redScore > blueScore) {
                    winnerBadgeHtml = `<span class="winner-badge red-win">Red +${diff.toFixed(1)}</span>`;
                } else if (blueScore > redScore) {
                    winnerBadgeHtml = `<span class="winner-badge blue-win">Blue +${diff.toFixed(1)}</span>`;
                } else {
                    winnerBadgeHtml = `<span class="winner-badge draw-win">Dead Heat</span>`;
                }

                const redClass = redScore >= blueScore ? "win" : "";
                const blueClass = blueScore >= redScore ? "win" : "";
                const winProbHtml = ((model === "xP" || model === "exp") && match.match13Pred && match.match13Pred.winProb !== null && match.match13Pred.winProb !== undefined)
                    ? `<div class="score-row" style="font-size: 0.72rem; color: #10b981; border-top: 1px dashed rgba(255,255,255,0.1); margin-top: 4px; padding-top: 2px;">
                        <span>Win Prob:</span>
                        <span>${(match.match13Pred.winProb * 100).toFixed(1)}% Red / ${((1 - match.match13Pred.winProb) * 100).toFixed(1)}% Blue</span>
                       </div>`
                    : "";
                detailsHtml = `
                    <div class="score-comp">
                        <div class="score-row ${redClass}">
                            <span style="color: #f87171;">Red Alliance:</span>
                            <span class="score-val">${redScore.toFixed(1)} ${unit}</span>
                        </div>
                        <div class="score-row ${blueClass}">
                            <span style="color: #60a5fa;">Blue Alliance:</span>
                            <span class="score-val">${blueScore.toFixed(1)} ${unit}</span>
                        </div>
                        ${winProbHtml}
                    </div>
                `;
            }
        }

        winnerCell.innerHTML = winnerBadgeHtml;
        detailsCell.innerHTML = detailsHtml;

        row.appendChild(matchCell);
        row.appendChild(redCell);
        row.appendChild(blueCell);
        row.appendChild(winnerCell);
        row.appendChild(detailsCell);

        tbody.appendChild(row);
    });
}

async function openPredictorModal(matchKey, matchLabel) {
    const modal = document.getElementById("predictor-modal");
    const modalLabel = document.getElementById("modal-match-label");
    const loadingState = document.getElementById("modal-loading-state");
    const workspace = document.getElementById("modal-workspace");
    const eventSelect = document.getElementById("event-select");
    const eventKey = eventSelect ? eventSelect.value : "";

    if (!modal) return;

    modalLabel.textContent = matchLabel || "Match Prediction";
    modal.classList.add("active");
    loadingState.classList.remove("hidden");
    workspace.classList.add("hidden");

    try {
        const prediction = await Obsidianscout.request(`/api/matches/predict?matchKey=${matchKey}&eventKey=${eventKey}`);
        
        renderModalPrediction(prediction);
        
        loadingState.classList.add("hidden");
        workspace.classList.remove("hidden");
    } catch (err) {
        console.error("Failed to load match prediction:", err);
        modal.classList.remove("active");
        Obsidianscout.showToast(err.message || "Failed to load prediction details", "error");
    }
}

function renderModalPrediction(data) {
    const red = data.redAlliance;
    const blue = data.blueAlliance;

    const isFtc = (window.Obsidianscout && typeof Obsidianscout.getProgram === 'function')
        ? Obsidianscout.getProgram() === "FTC"
        : (appSettings && appSettings.program === "FTC");
    const effectiveUseEpa = !isFtc && appSettings && appSettings.useStatboticsEpa;
    const effectiveUsexP = !isFtc && appSettings && (appSettings.useMatch13xP ?? appSettings.useMatch13Exp);
    const effectiveUseOpr = appSettings && appSettings.useTbaOpr;

    // Scouted Score Comparison Bar
    const redScouted = red.totalScoutedScore;
    const blueScouted = blue.totalScoutedScore;
    document.getElementById("modal-lbl-scouted-red").textContent = `Red: ${redScouted.toFixed(1)} pts`;
    document.getElementById("modal-lbl-scouted-blue").textContent = `Blue: ${blueScouted.toFixed(1)} pts`;
    updateModalBar("modal-bar-scouted-red", "modal-bar-scouted-blue", redScouted, blueScouted);
    renderModalSpotlight("modal-spotlight-scouted-winner", "modal-spotlight-scouted-subtext", redScouted, blueScouted, "Scouted");

    // EPA Comparison Bar & Card
    const epaComp = document.getElementById("modal-epa-comparison");
    const epaCard = document.getElementById("modal-spotlight-epa-card");
    if (!effectiveUseEpa) {
        if (epaComp) epaComp.style.display = "none";
        if (epaCard) epaCard.style.display = "none";
    } else {
        if (epaComp) epaComp.style.display = "";
        if (epaCard) epaCard.style.display = "";
        const redEpa = red.totalEpa;
        const blueEpa = blue.totalEpa;
        document.getElementById("modal-lbl-epa-red").textContent = `Red: ${redEpa.toFixed(1)}`;
        document.getElementById("modal-lbl-epa-blue").textContent = `Blue: ${blueEpa.toFixed(1)}`;
        updateModalBar("modal-bar-epa-red", "modal-bar-epa-blue", redEpa, blueEpa);
        renderModalSpotlight("modal-spotlight-epa-winner", "modal-spotlight-epa-subtext", redEpa, blueEpa, "EPA");
    }

    // xP Comparison Bar & Card
    const xPComp = document.getElementById("modal-xP-comparison");
    const xPCard = document.getElementById("modal-spotlight-xP-card");
    if (!effectiveUsexP) {
        if (xPComp) xPComp.style.display = "none";
        if (xPCard) xPCard.style.display = "none";
    } else {
        if (xPComp) xPComp.style.display = "";
        if (xPCard) xPCard.style.display = "";
        const redxP = red.totalxP ?? red.totalExp ?? 0;
        const bluexP = blue.totalxP ?? blue.totalExp ?? 0;
        document.getElementById("modal-lbl-xP-red").textContent = `Red: ${redxP.toFixed(1)}`;
        document.getElementById("modal-lbl-xP-blue").textContent = `Blue: ${bluexP.toFixed(1)}`;
        updateModalBar("modal-bar-xP-red", "modal-bar-xP-blue", redxP, bluexP);
        renderModalSpotlight("modal-spotlight-xP-winner", "modal-spotlight-xP-subtext", redxP, bluexP, "xP");
    }

    // OPR Comparison Bar & Card
    const oprComp = document.getElementById("modal-opr-comparison");
    const oprCard = document.getElementById("modal-spotlight-opr-card");
    const modalOprTitle = document.querySelector("#modal-opr-comparison .comp-bar-label span:nth-child(2)");
    if (modalOprTitle) {
        modalOprTitle.textContent = isFtc ? t('predictor.ftcscout_opr', "FTC Scout OPR") : t('alliance-selection.tba_opr', "TBA OPR");
    }

    if (!effectiveUseOpr) {
        if (oprComp) oprComp.style.display = "none";
        if (oprCard) oprCard.style.display = "none";
    } else {
        if (oprComp) oprComp.style.display = "";
        if (oprCard) oprCard.style.display = "";
        const redOpr = red.totalOpr;
        const blueOpr = blue.totalOpr;
        document.getElementById("modal-lbl-opr-red").textContent = `Red: ${redOpr.toFixed(1)}`;
        document.getElementById("modal-lbl-opr-blue").textContent = `Blue: ${blueOpr.toFixed(1)}`;
        updateModalBar("modal-bar-opr-red", "modal-bar-opr-blue", redOpr, blueOpr);
        renderModalSpotlight("modal-spotlight-opr-winner", "modal-spotlight-opr-subtext", redOpr, blueOpr, "OPR");
    }

    // Red/Blue Alliance totals
    document.getElementById("modal-red-total-scouted").textContent = `${redScouted.toFixed(1)} pts`;
    document.getElementById("modal-blue-total-scouted").textContent = `${blueScouted.toFixed(1)} pts`;

    // Render team lists
    renderModalTeamList("modal-red-team-list", red.teams, effectiveUseEpa, effectiveUsexP, effectiveUseOpr);
    renderModalTeamList("modal-blue-team-list", blue.teams, effectiveUseEpa, effectiveUsexP, effectiveUseOpr);
}

function updateModalBar(redBarId, blueBarId, redVal, blueVal) {
    const total = redVal + blueVal;
    const redBar = document.getElementById(redBarId);
    const blueBar = document.getElementById(blueBarId);

    if (!redBar || !blueBar) return;

    if (total === 0) {
        redBar.style.width = "50%";
        blueBar.style.width = "50%";
    } else {
        const redPercent = (redVal / total) * 100;
        const bluePercent = (blueVal / total) * 100;
        redBar.style.width = `${redPercent}%`;
        blueBar.style.width = `${bluePercent}%`;
    }
}

function renderModalSpotlight(winnerId, subtextId, redVal, blueVal, label) {
    const nameEl = document.getElementById(winnerId);
    const subEl = document.getElementById(subtextId);

    if (!nameEl || !subEl) return;

    nameEl.className = "winner-name"; // reset
    if (redVal === 0 && blueVal === 0) {
        nameEl.textContent = t('predictor.no_data', "No Data");
        nameEl.classList.add("winner-draw");
        subEl.textContent = `Insufficient ${label} entries for predictions.`;
        return;
    }

    const diff = Math.abs(redVal - blueVal);
    if (redVal > blueVal) {
        nameEl.textContent = t('predictor.red_alliance', "Red Alliance");
        nameEl.classList.add("winner-red");
        subEl.textContent = `Predicted to win by ${diff.toFixed(1)} ${label.toLowerCase() === 'scouted' ? 'pts' : 'units'}`;
    } else if (blueVal > redVal) {
        nameEl.textContent = t('predictor.blue_alliance', "Blue Alliance");
        nameEl.classList.add("winner-blue");
        subEl.textContent = `Predicted to win by ${diff.toFixed(1)} ${label.toLowerCase() === 'scouted' ? 'pts' : 'units'}`;
    } else {
        nameEl.textContent = t('predictor.dead_heat', "Dead Heat / Draw");
        nameEl.classList.add("winner-draw");
        subEl.textContent = `Alliances have identical combined ${label} values.`;
    }
}

function renderModalTeamList(listId, teams, effectiveUseEpa, effectiveUsexP, effectiveUseOpr) {
    const list = document.getElementById(listId);
    if (!list) return;
    list.innerHTML = "";

    teams.forEach((t) => {
        const row = document.createElement("div");
        row.className = "team-row-predictor";

        let primaryLabel = t.averageScoutedScore !== null 
            ? `${t.averageScoutedScore.toFixed(1)} pts` 
            : "No scouted data";
        
        let metricsHtml = `<span class="metric-pill">${t.scoutedMatchesCount} matches</span>`;
        if (t.epa !== null && effectiveUseEpa) {
            metricsHtml += `<span class="metric-pill">EPA: ${t.epa.toFixed(1)}</span>`;
        }
        const xPVal = t.xP ?? t.exp;
        if (xPVal !== null && xPVal !== undefined && effectiveUsexP) {
            metricsHtml += `<span class="metric-pill">xP: ${xPVal.toFixed(1)}</span>`;
        }
        if (t.opr !== null && effectiveUseOpr) {
            metricsHtml += `<span class="metric-pill">OPR: ${t.opr.toFixed(1)}</span>`;
        }

        if (t.recencyWeighted) {
            metricsHtml += `<span class="metric-pill" title="${translateText('predictor.recency_weighted_tip', "Recent matches count more in this team's scouted average (Recency Bias setting).")}">${translateText('predictor.recency_weighted', 'Recency-weighted')}</span>`;
        }

        const displayNum = (window.Obsidianscout && typeof Obsidianscout.formatTeam === 'function')
            ? Obsidianscout.formatTeam(t.teamKey, t.teamNumber)
            : t.teamNumber;
            
        let warnIcon = "";
        if (t.hasDiscrepancy) {
            warnIcon = `<span style="color: #eab308; margin-left: 6px; font-weight: bold; cursor: help;" title="Discrepancy warning: Partner teams disagree on scouting values for this team.">⚠️</span>`;
        }

        row.innerHTML = `
            <div class="team-info-main">
                <div style="display: flex; align-items: center;"><span class="team-number-badge">${displayNum}</span>${warnIcon}</div>
                <span class="team-nickname" style="margin-top: 4px;">${t.nickname || ''}</span>
            </div>
            <div style="text-align: right;">
                <div style="font-weight: 700; font-size: 0.95rem;">${primaryLabel}</div>
                <div class="metric-pill-container" style="justify-content: flex-end;">
                    ${metricsHtml}
                </div>
            </div>
        `;
        list.appendChild(row);
    });
}
