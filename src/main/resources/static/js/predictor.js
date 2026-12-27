
function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}
// Team render loops name their item `t`, which shadows the helper above; use this alias inside them.
const translateText = t;

let originalMainContentHTML = "";
let mainContentWrapper = null;
let mainContent = null;
let currentPrediction = null;
let currentSettings = null;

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

    mainContent = document.querySelector(".main-content");
    if (mainContent) {
        const siblings = Array.from(mainContent.children).filter(child => !child.classList.contains("banner-container"));
        mainContentWrapper = document.createElement("div");
        mainContentWrapper.id = "predictor-wrapper";
        siblings.forEach(child => mainContentWrapper.appendChild(child));
        mainContent.appendChild(mainContentWrapper);
        originalMainContentHTML = mainContentWrapper.innerHTML;
        await loadPredictorData();
    }
});

async function loadPredictorData() {
    if (!mainContentWrapper) return;
    Obsidianscout.showLoadingSpinner(mainContentWrapper, "Loading predictor data...");

    try {
        const settingsResponse = await Obsidianscout.request("/api/settings");
        const settings = settingsResponse.settings;
        currentSettings = settings;
        const currentEventKey = Obsidianscout.resolveEventKey(settings);

        mainContentWrapper.innerHTML = originalMainContentHTML;
        if (Obsidianscout.translateRebuiltPage) Obsidianscout.translateRebuiltPage();

        const matchSelect = document.getElementById("match-select");
        const workspace = document.getElementById("predictor-workspace");
        const emptyState = document.getElementById("predictor-empty-state");

        const datasourceSelect = document.getElementById("datasource-select");
        const datasourceField = document.getElementById("datasource-field");

        const isFtc = (window.Obsidianscout && typeof Obsidianscout.getProgram === 'function')
            ? Obsidianscout.getProgram() === "FTC"
            : (settings && settings.program === "FTC");

        if (isFtc) {
            const noticeEl = document.querySelector(".notice[data-i18n='predictor.notice']");
            if (noticeEl) {
                noticeEl.textContent = t('predictor.notice_ftc', "Select any match in the active event to compare the alliances and predict the outcome using scouted data or OPR.");
            }
        }

        const effectiveUseEpa = !isFtc && settings.useStatboticsEpa;
        const effectiveUsexP = !isFtc && (settings.useMatch13xP ?? settings.useMatch13Exp);
        const effectiveUseOpr = settings.useTbaOpr;

        // Apply initial visibility & labels to DOM elements even before a match is selected
        const epaComp = document.getElementById("epa-comparison");
        const epaCard = document.getElementById("spotlight-epa-card");
        if (epaComp) {
            if (!effectiveUseEpa) epaComp.classList.add("hidden");
            else epaComp.classList.remove("hidden");
        }
        if (epaCard) {
            if (!effectiveUseEpa) epaCard.classList.add("hidden");
            else epaCard.classList.remove("hidden");
        }

        const xPComp = document.getElementById("xP-comparison");
        const xPCard = document.getElementById("spotlight-xP-card");
        if (xPComp) {
            if (!effectiveUsexP) xPComp.classList.add("hidden");
            else xPComp.classList.remove("hidden");
        }
        if (xPCard) {
            if (!effectiveUsexP) xPCard.classList.add("hidden");
            else xPCard.classList.remove("hidden");
        }

        const oprComp = document.getElementById("opr-comparison");
        const oprCard = document.getElementById("spotlight-opr-card");
        if (oprComp) {
            if (!effectiveUseOpr) oprComp.classList.add("hidden");
            else {
                oprComp.classList.remove("hidden");
                const oprTitleSpan = oprComp.querySelector(".comp-bar-label span:nth-child(2)");
                if (oprTitleSpan) {
                    oprTitleSpan.textContent = isFtc ? t('predictor.ftcscout_opr', "FTC Scout OPR") : t('alliance-selection.tba_opr', "TBA OPR");
                }
            }
        }
        if (oprCard) {
            if (!effectiveUseOpr) oprCard.classList.add("hidden");
            else {
                oprCard.classList.remove("hidden");
                const oprCardTitle = oprCard.querySelector(".winner-spotlight-title");
                if (oprCardTitle && isFtc) {
                    oprCardTitle.textContent = "FTC Scout OPR Prediction";
                }
                const oprCardSubtext = oprCard.querySelector(".winner-subtext");
                if (oprCardSubtext && isFtc) {
                    oprCardSubtext.textContent = "No FTC Scout OPR data synced";
                }
            }
        }

        const activeSourcesCount = (effectiveUseEpa ? 1 : 0) + (effectiveUsexP ? 1 : 0) + (effectiveUseOpr ? 1 : 0);
        if (activeSourcesCount > 0) {
            datasourceField.classList.remove("hidden");
            datasourceSelect.innerHTML = "";

            if (activeSourcesCount >= 1) {
                const optAll = document.createElement("option");
                optAll.value = "all";
                optAll.textContent = t('predictor.all_sources', "All Sources");
                datasourceSelect.appendChild(optAll);
            }

            const optScouted = document.createElement("option");
            optScouted.value = "scouted";
            optScouted.textContent = t('predictor.scouted_data', "Scouted Data");
            datasourceSelect.appendChild(optScouted);

            if (effectiveUseEpa) {
                const optEpa = document.createElement("option");
                optEpa.value = "epa";
                optEpa.textContent = t('predictor.statbotics_epa', "Statbotics EPA");
                datasourceSelect.appendChild(optEpa);
            }

            if (effectiveUsexP) {
                const optxP = document.createElement("option");
                optxP.value = "xP";
                optxP.textContent = t('alliance-selection.match13_xP', "Match 13 xP");
                datasourceSelect.appendChild(optxP);
            }

            if (effectiveUseOpr) {
                const optOpr = document.createElement("option");
                optOpr.value = "opr";
                optOpr.textContent = isFtc ? t('predictor.ftcscout_opr', "FTC Scout OPR") : t('predictor.tba_opr', "TBA OPR");
                datasourceSelect.appendChild(optOpr);
            }

            const datasourceParam = new URLSearchParams(window.location.search).get("datasource");
            if (datasourceParam) {
                const validOptions = Array.from(datasourceSelect.options).map(o => o.value);
                if (validOptions.includes(datasourceParam)) {
                    datasourceSelect.value = datasourceParam;
                }
            }

            datasourceSelect.addEventListener("change", () => {
                if (currentPrediction) {
                    renderPrediction(currentPrediction);
                }
            });
        } else {
            datasourceField.classList.add("hidden");
        }

        const urlParams = new URLSearchParams(window.location.search);
        const matchKeyParam = (urlParams.get("match") || urlParams.get("matchKey") || urlParams.get("matchNumber") || "").trim() || null;
        const eventKeyParam = urlParams.get("eventKey");
        let inferredEventKey = null;
        if (matchKeyParam) {
            const regexMatch = matchKeyParam.match(/^([0-9]{4}[a-zA-Z0-9]+)/);
            if (regexMatch) {
                inferredEventKey = regexMatch[1];
            }
        }
        const targetEventKey = eventKeyParam || inferredEventKey || currentEventKey;

        if (!targetEventKey) {
            matchSelect.innerHTML = '<option value="">No event configured in settings</option>';
            return;
        }

        const matches = await Obsidianscout.request(`/api/matches?eventKey=${targetEventKey}`);
        matchSelect.innerHTML = '<option value="">-- Choose a Match --</option>';
        if (matches.length === 0) {
            matchSelect.innerHTML = '<option value="">No matches found for event</option>';
            return;
        }

        matches.forEach((match) => {
            const opt = document.createElement("option");
            opt.value = match.matchKey;
            opt.textContent = (window.Obsidianscout && typeof Obsidianscout.localize === 'function') ? (Obsidianscout.localize(match.label) || `${match.compLevel.toUpperCase()} ${match.matchNumber || ""}`) : (match.label || `${match.compLevel.toUpperCase()} ${match.matchNumber || ""}`);
            matchSelect.appendChild(opt);
        });

        const loadingState = document.getElementById("predictor-loading-state");
        const loadingText = document.getElementById("predictor-loading-text");

        const showPrediction = async () => {
            const quiet = Obsidianscout.isQuietRefresh();
            const matchKey = matchSelect.value;
            if (!matchKey) {
                workspace.classList.add("hidden");
                emptyState.classList.remove("hidden");
                if (loadingState) loadingState.classList.add("hidden");
                currentPrediction = null;
                return;
            }

            try {
                if (!quiet) {
                    workspace.classList.add("hidden");
                    emptyState.classList.add("hidden");
                }
                
                if (loadingState && loadingText && !quiet) {
                    const datasourceSelect = document.getElementById("datasource-select");
                    const selectedSource = (currentSettings && (currentSettings.useStatboticsEpa || currentSettings.useTbaOpr) && datasourceSelect) 
                        ? datasourceSelect.value 
                        : "scouted";
                    
                    if (selectedSource === "epa" || selectedSource === "opr" || selectedSource === "all") {
                        loadingText.textContent = t("event_predictor.fetching", "Fetching data from API...");
                    } else {
                        loadingText.textContent = t("event_predictor.calculating", "Calculating predictions...");
                    }
                    loadingState.classList.remove("hidden");
                }

                const prediction = await Obsidianscout.request(`/api/matches/predict?matchKey=${matchKey}&eventKey=${targetEventKey}`);
                currentPrediction = prediction;
                renderPrediction(prediction);
                
                if (loadingState) loadingState.classList.add("hidden");
                workspace.classList.remove("hidden");
            } catch (err) {
                if (quiet) throw err;
                console.error("Prediction fetch failed", err);
                if (loadingState) loadingState.classList.add("hidden");
                emptyState.classList.remove("hidden");
                Obsidianscout.showToast(err.message || "Failed to load prediction details", "error");
            }
        };
        matchSelect.addEventListener("change", showPrediction);
        Obsidianscout.liveRefresh(["scouting", "schedule", "rankings"], async () => {
            if (matchSelect.value) await showPrediction();
        }, { minIntervalMs: 10000, eventKey: () => targetEventKey });

        const btnSharePrediction = document.getElementById("btn-share-prediction");
        if (btnSharePrediction) {
            btnSharePrediction.addEventListener("click", async () => {
                if (!currentPrediction) {
                    Obsidianscout.showToast("Please select a match to predict before sharing", "warning");
                    return;
                }
                const { openShareModal } = await import("./components/share-modal.js");
                const matchLabel = matchSelect.options[matchSelect.selectedIndex]?.text || matchSelect.value;
                openShareModal({
                    defaultTitle: `Match Prediction - ${matchLabel}`,
                    resourceType: "predictor",
                    eventKey: targetEventKey,
                    payloadProvider: () => {
                        const dsVal = (datasourceSelect && !datasourceField.classList.contains("hidden")) ? datasourceSelect.value : "all";
                        return {
                            resourceType: "predictor",
                            targetEventKey: targetEventKey,
                            queryConfig: {
                                matchKey: matchSelect.value,
                                eventKey: targetEventKey,
                                label: matchLabel,
                                datasource: dsVal
                            },
                            snapshotData: {
                                matchKey: matchSelect.value,
                                eventKey: targetEventKey,
                                label: matchLabel,
                                datasource: dsVal,
                                prediction: currentPrediction,
                                settings: currentSettings,
                                redAlliance: currentPrediction.redAlliance,
                                blueAlliance: currentPrediction.blueAlliance,
                                redTeams: currentPrediction.redAlliance ? currentPrediction.redAlliance.teams : [],
                                blueTeams: currentPrediction.blueAlliance ? currentPrediction.blueAlliance.teams : [],
                                redPredictedScore: currentPrediction.redAlliance ? currentPrediction.redAlliance.predictedScore : null,
                                bluePredictedScore: currentPrediction.blueAlliance ? currentPrediction.blueAlliance.predictedScore : null,
                                redWinProb: currentPrediction.redWinProbability,
                                blueWinProb: currentPrediction.blueWinProbability,
                                predictionNotes: currentPrediction.summary || null
                            }
                        };
                    }
                });
            });
        }

        if (matchKeyParam) {
            const normalizedKey = matchKeyParam.toLowerCase().trim();
            let foundVal = null;
            for (let i = 0; i < matchSelect.options.length; i++) {
                const optVal = matchSelect.options[i].value.toLowerCase().trim();
                if (!optVal) continue;
                if (optVal === normalizedKey ||
                    optVal.endsWith(`_${normalizedKey}`) ||
                    optVal.endsWith(normalizedKey) ||
                    normalizedKey.endsWith(`_${optVal}`) ||
                    normalizedKey.endsWith(optVal)) {
                    foundVal = matchSelect.options[i].value;
                    break;
                }
                const optText = matchSelect.options[i].textContent.toLowerCase().trim();
                if (optText === normalizedKey || optText.endsWith(` ${normalizedKey}`)) {
                    foundVal = matchSelect.options[i].value;
                    break;
                }
            }
            if (foundVal) {
                matchSelect.value = foundVal;
                matchSelect.dispatchEvent(new Event("change"));
            } else {
                console.warn("Match key option not found in select dropdown:", matchKeyParam);
            }
        }
    } catch (error) {
        console.error("Failed to load predictor data:", error);
        Obsidianscout.showRetryButton(mainContentWrapper, "Failed to load predictor data: " + error.message, loadPredictorData);
    }
}

function renderPrediction(data) {
    const red = data.redAlliance;
    const blue = data.blueAlliance;

    const isFtc = (window.Obsidianscout && typeof Obsidianscout.getProgram === 'function') 
        ? Obsidianscout.getProgram() === "FTC" 
        : (currentSettings && currentSettings.program === "FTC");
    const effectiveUseEpa = !isFtc && currentSettings && currentSettings.useStatboticsEpa;
    const effectiveUsexP = !isFtc && currentSettings && (currentSettings.useMatch13xP ?? currentSettings.useMatch13Exp);
    const effectiveUseOpr = currentSettings && currentSettings.useTbaOpr;

    const datasourceSelect = document.getElementById("datasource-select");
    const selectedSource = (currentSettings && (effectiveUseEpa || effectiveUsexP || effectiveUseOpr) && datasourceSelect) 
        ? datasourceSelect.value 
        : "scouted";

    const scoutedComp = document.getElementById("scouted-comparison");
    const epaComp = document.getElementById("epa-comparison");
    const xPComp = document.getElementById("xP-comparison");
    const oprComp = document.getElementById("opr-comparison");

    const scoutedCard = document.getElementById("spotlight-scouted-card");
    const epaCard = document.getElementById("spotlight-epa-card");
    const xPCard = document.getElementById("spotlight-xP-card");
    const oprCard = document.getElementById("spotlight-opr-card");

    // Update OPR comparison title for FTC vs FRC
    const oprTitleSpan = oprComp ? oprComp.querySelector(".comp-bar-label span:nth-child(2)") : null;
    if (oprTitleSpan) {
        oprTitleSpan.textContent = isFtc ? t('predictor.ftcscout_opr', "FTC Scout OPR") : t('predictor.tba_opr', "TBA OPR");
    }

    // 1. Scouted Score Comparison Bar
    const redScouted = red.totalScoutedScore;
    const blueScouted = blue.totalScoutedScore;
    document.getElementById("lbl-scouted-red").textContent = `Red: ${redScouted.toFixed(1)} pts`;
    document.getElementById("lbl-scouted-blue").textContent = `Blue: ${blueScouted.toFixed(1)} pts`;
    updateBar("bar-scouted-red", "bar-scouted-blue", redScouted, blueScouted);
    renderSpotlight("spotlight-scouted-winner", "spotlight-scouted-subtext", redScouted, blueScouted, "Scouted");

    // 2. EPA Comparison Bar
    if (effectiveUseEpa) {
        const redEpa = red.totalEpa;
        const blueEpa = blue.totalEpa;
        document.getElementById("lbl-epa-red").textContent = `Red: ${redEpa.toFixed(1)}`;
        document.getElementById("lbl-epa-blue").textContent = `Blue: ${blueEpa.toFixed(1)}`;
        updateBar("bar-epa-red", "bar-epa-blue", redEpa, blueEpa);
        renderSpotlight("spotlight-epa-winner", "spotlight-epa-subtext", redEpa, blueEpa, "EPA");
    }

    // 3. xP Comparison Bar
    if (effectiveUsexP) {
        const redxP = red.totalxP ?? red.totalExp ?? 0.0;
        const bluexP = blue.totalxP ?? blue.totalExp ?? 0.0;
        const lblxPRed = document.getElementById("lbl-xP-red");
        const lblxPBlue = document.getElementById("lbl-xP-blue");
        if (lblxPRed) lblxPRed.textContent = `Red: ${redxP.toFixed(1)}`;
        if (lblxPBlue) lblxPBlue.textContent = `Blue: ${bluexP.toFixed(1)}`;
        updateBar("bar-xP-red", "bar-xP-blue", redxP, bluexP);
        if (data.match13Pred && data.match13Pred.winProb !== null && data.match13Pred.winProb !== undefined) {
            const winProb = data.match13Pred.winProb;
            const subtext = `Win Prob: ${(winProb * 100).toFixed(1)}% Red / ${((1 - winProb) * 100).toFixed(1)}% Blue (Diff: ${Math.abs(redxP - bluexP).toFixed(1)})`;
            renderSpotlight("spotlight-xP-winner", "spotlight-xP-subtext", redxP, bluexP, "xP", subtext);
        } else {
            renderSpotlight("spotlight-xP-winner", "spotlight-xP-subtext", redxP, bluexP, "xP");
        }
    }

    // 4. OPR Comparison Bar
    if (effectiveUseOpr) {
        const redOpr = red.totalOpr;
        const blueOpr = blue.totalOpr;
        document.getElementById("lbl-opr-red").textContent = `Red: ${redOpr.toFixed(1)}`;
        document.getElementById("lbl-opr-blue").textContent = `Blue: ${blueOpr.toFixed(1)}`;
        updateBar("bar-opr-red", "bar-opr-blue", redOpr, blueOpr);
        renderSpotlight("spotlight-opr-winner", "spotlight-opr-subtext", redOpr, blueOpr, "OPR");
    }

    // Toggle Visibility
    if (selectedSource === "all") {
        scoutedComp.classList.remove("hidden");
        scoutedCard.classList.remove("hidden");
        if (effectiveUseEpa) {
            epaComp.classList.remove("hidden");
            epaCard.classList.remove("hidden");
        } else {
            epaComp.classList.add("hidden");
            epaCard.classList.add("hidden");
        }
        if (effectiveUsexP && xPComp && xPCard) {
            xPComp.classList.remove("hidden");
            xPCard.classList.remove("hidden");
        } else if (xPComp && xPCard) {
            xPComp.classList.add("hidden");
            xPCard.classList.add("hidden");
        }
        if (effectiveUseOpr) {
            oprComp.classList.remove("hidden");
            oprCard.classList.remove("hidden");
        } else {
            oprComp.classList.add("hidden");
            oprCard.classList.add("hidden");
        }

        document.getElementById("red-total-scouted").textContent = `${redScouted.toFixed(1)} pts`;
        document.getElementById("blue-total-scouted").textContent = `${blueScouted.toFixed(1)} pts`;
    } else if (selectedSource === "scouted") {
        scoutedComp.classList.remove("hidden");
        scoutedCard.classList.remove("hidden");
        epaComp.classList.add("hidden");
        epaCard.classList.add("hidden");
        if (xPComp) xPComp.classList.add("hidden");
        if (xPCard) xPCard.classList.add("hidden");
        oprComp.classList.add("hidden");
        oprCard.classList.add("hidden");

        document.getElementById("red-total-scouted").textContent = `${redScouted.toFixed(1)} pts`;
        document.getElementById("blue-total-scouted").textContent = `${blueScouted.toFixed(1)} pts`;
    } else if (selectedSource === "epa" && effectiveUseEpa) {
        scoutedComp.classList.add("hidden");
        scoutedCard.classList.add("hidden");
        epaComp.classList.remove("hidden");
        epaCard.classList.remove("hidden");
        if (xPComp) xPComp.classList.add("hidden");
        if (xPCard) xPCard.classList.add("hidden");
        oprComp.classList.add("hidden");
        oprCard.classList.add("hidden");

        const redEpa = red.totalEpa;
        const blueEpa = blue.totalEpa;
        document.getElementById("red-total-scouted").textContent = `${redEpa.toFixed(1)} EPA`;
        document.getElementById("blue-total-scouted").textContent = `${blueEpa.toFixed(1)} EPA`;
    } else if ((selectedSource === "xP" || selectedSource === "exp") && effectiveUsexP) {
        scoutedComp.classList.add("hidden");
        scoutedCard.classList.add("hidden");
        epaComp.classList.add("hidden");
        epaCard.classList.add("hidden");
        if (xPComp) xPComp.classList.remove("hidden");
        if (xPCard) xPCard.classList.remove("hidden");
        oprComp.classList.add("hidden");
        oprCard.classList.add("hidden");

        const redxP = red.totalxP ?? red.totalExp ?? 0.0;
        const bluexP = blue.totalxP ?? blue.totalExp ?? 0.0;
        document.getElementById("red-total-scouted").textContent = `${redxP.toFixed(1)} xP`;
        document.getElementById("blue-total-scouted").textContent = `${bluexP.toFixed(1)} xP`;
    } else if (selectedSource === "opr" && effectiveUseOpr) {
        scoutedComp.classList.add("hidden");
        scoutedCard.classList.add("hidden");
        epaComp.classList.add("hidden");
        epaCard.classList.add("hidden");
        if (xPComp) xPComp.classList.add("hidden");
        if (xPCard) xPCard.classList.add("hidden");
        oprComp.classList.remove("hidden");
        oprCard.classList.remove("hidden");

        const redOpr = red.totalOpr;
        const blueOpr = blue.totalOpr;
        document.getElementById("red-total-scouted").textContent = `${redOpr.toFixed(1)} OPR`;
        document.getElementById("blue-total-scouted").textContent = `${blueOpr.toFixed(1)} OPR`;
    }

    // 5. Build Team Breakdown Lists
    renderTeamList("red-team-list", red.teams, selectedSource, effectiveUseEpa, effectiveUsexP, effectiveUseOpr);
    renderTeamList("blue-team-list", blue.teams, selectedSource, effectiveUseEpa, effectiveUsexP, effectiveUseOpr);

    // 6. Why this prediction
    if (window.PredictionWhy) {
        PredictionWhy.render(document.getElementById("prediction-why-card"), data, selectedSource, { isFtc });
    }
}

function updateBar(redBarId, blueBarId, redVal, blueVal) {
    const total = redVal + blueVal;
    const redBar = document.getElementById(redBarId);
    const blueBar = document.getElementById(blueBarId);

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

function renderSpotlight(winnerId, subtextId, redVal, blueVal, label, customSubtext) {
    const nameEl = document.getElementById(winnerId);
    const subEl = document.getElementById(subtextId);

    nameEl.className = "winner-name"; // reset
    if (redVal === 0 && blueVal === 0) {
        nameEl.textContent = t('predictor.no_data', "No Data");
        nameEl.classList.add("winner-draw");
        subEl.textContent = customSubtext || `Insufficient ${label} entries for predictions.`;
        return;
    }

    const diff = Math.abs(redVal - blueVal);
    if (redVal > blueVal) {
        nameEl.textContent = t('predictor.red_alliance', "Red Alliance");
        nameEl.classList.add("winner-red");
        subEl.textContent = customSubtext || `Predicted to win by ${diff.toFixed(1)} ${label.toLowerCase() === 'scouted' ? 'pts' : 'units'}`;
    } else if (blueVal > redVal) {
        nameEl.textContent = t('predictor.blue_alliance', "Blue Alliance");
        nameEl.classList.add("winner-blue");
        subEl.textContent = customSubtext || `Predicted to win by ${diff.toFixed(1)} ${label.toLowerCase() === 'scouted' ? 'pts' : 'units'}`;
    } else {
        nameEl.textContent = t('predictor.dead_heat', "Dead Heat / Draw");
        nameEl.classList.add("winner-draw");
        subEl.textContent = customSubtext || `Alliances have identical combined ${label} values.`;
    }
}

function renderTeamList(listId, teams, selectedSource, effectiveUseEpa, effectiveUsexP, effectiveUseOpr) {
    const list = document.getElementById(listId);
    list.innerHTML = "";

    teams.forEach((t) => {
        const row = document.createElement("div");
        row.className = "team-row-predictor";

        let primaryLabel = "";
        let metricsHtml = "";

        if (selectedSource === "scouted" || selectedSource === "all") {
            primaryLabel = t.averageScoutedScore !== null 
                ? `${t.averageScoutedScore.toFixed(1)} pts` 
                : "No scouted data";
            
            metricsHtml += `<span class="metric-pill">${t.scoutedMatchesCount} matches</span>`;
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
        } else if ((selectedSource === "xP" || selectedSource === "exp") && effectiveUsexP) {
            const xPVal = t.xP ?? t.exp;
            primaryLabel = xPVal !== null && xPVal !== undefined 
                ? `${xPVal.toFixed(1)} xP` 
                : "No xP data";
            const match13Detail = t.match13TeamxP ?? t.match13TeamExp;
            if (match13Detail) {
                const auto = match13Detail.xAutoPost !== null ? match13Detail.xAutoPost.toFixed(1) : "-";
                const tele = match13Detail.xTelePost !== null ? match13Detail.xTelePost.toFixed(1) : "-";
                const end = match13Detail.xEndPost !== null ? match13Detail.xEndPost.toFixed(1) : "-";
                metricsHtml += `<span class="metric-pill" title="Auto: ${auto}, Teleop: ${tele}, Endgame: ${end}">Auto: ${auto} | Tele: ${tele} | End: ${end}</span>`;
            }
            
            metricsHtml += `<span class="metric-pill">${t.scoutedMatchesCount} matches</span>`;
            if (t.averageScoutedScore !== null) {
                metricsHtml += `<span class="metric-pill">Scouted: ${t.averageScoutedScore.toFixed(1)} pts</span>`;
            }
            if (xPVal !== null && xPVal !== undefined && effectiveUsexP) {
                metricsHtml += `<span class="metric-pill">xP: ${xPVal.toFixed(1)}</span>`;
            }
            if (t.opr !== null && effectiveUseOpr) {
                metricsHtml += `<span class="metric-pill">OPR: ${t.opr.toFixed(1)}</span>`;
            }
        } else if ((selectedSource === "xP" || selectedSource === "exp") && effectiveUsexP) {
            const xPVal = t.xP ?? t.exp;
            primaryLabel = xPVal !== null && xPVal !== undefined
                ? `${xPVal.toFixed(1)} xP` 
                : "No xP data";
            
            metricsHtml += `<span class="metric-pill">${t.scoutedMatchesCount} matches</span>`;
            if (t.averageScoutedScore !== null) {
                metricsHtml += `<span class="metric-pill">Scouted: ${t.averageScoutedScore.toFixed(1)} pts</span>`;
            }
            if (t.epa !== null && effectiveUseEpa) {
                metricsHtml += `<span class="metric-pill">EPA: ${t.epa.toFixed(1)}</span>`;
            }
            if (t.opr !== null && effectiveUseOpr) {
                metricsHtml += `<span class="metric-pill">OPR: ${t.opr.toFixed(1)}</span>`;
            }
        } else if (selectedSource === "opr" && effectiveUseOpr) {
            primaryLabel = t.opr !== null 
                ? `${t.opr.toFixed(1)} OPR` 
                : "No OPR data";
            
            metricsHtml += `<span class="metric-pill">${t.scoutedMatchesCount} matches</span>`;
            if (t.averageScoutedScore !== null) {
                metricsHtml += `<span class="metric-pill">Scouted: ${t.averageScoutedScore.toFixed(1)} pts</span>`;
            }
            if (t.epa !== null && effectiveUseEpa) {
                metricsHtml += `<span class="metric-pill">EPA: ${t.epa.toFixed(1)}</span>`;
            }
            const xPVal = t.xP ?? t.exp;
            if (xPVal !== null && xPVal !== undefined && effectiveUsexP) {
                metricsHtml += `<span class="metric-pill">xP: ${xPVal.toFixed(1)}</span>`;
            }
        }

        if (t.recencyWeighted) {
            metricsHtml += `<span class="metric-pill" title="${translateText('predictor.recency_weighted_tip', "Recent matches count more in this team's scouted average (Recency Bias setting).")}">${translateText('predictor.recency_weighted', 'Recency-weighted')}</span>`;
        }

        const displayNum = Obsidianscout.formatTeam(t.teamKey, t.teamNumber);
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
