const AUTO_SYNC_MS = 7.5 * 60 * 1000;

function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}

function formatTemplate(template, values) {
    return template.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? ''));
}

function localizeTimezone(timezone) {
    const timezoneKeyMap = {
        'America/New_York': 'timezone.eastern',
        'America/Chicago': 'timezone.central',
        'America/Denver': 'timezone.mountain',
        'America/Los_Angeles': 'timezone.pacific',
        'America/Phoenix': 'timezone.arizona',
        'America/Anchorage': 'timezone.alaska',
        'Pacific/Honolulu': 'timezone.hawaii',
        UTC: 'timezone.utc',
        'Europe/London': 'timezone.london',
        'Europe/Paris': 'timezone.paris',
        'Asia/Tokyo': 'timezone.tokyo',
        'Australia/Sydney': 'timezone.sydney'
    };
    const key = timezoneKeyMap[timezone];
    return key ? t(key, timezone) : timezone;
}

function cleanTeamNumber(raw) {
    return String(raw || "").replace(/^(frc|ftc)/i, "").trim();
}

let originalDashboardHTML = "";
let dashboardContainer = null;
let currentUser = null;
let currentEventKey = "";
let currentSettings = null;
let hasRenderedFromCache = false;
let languageChangeBound = false;

function paintCachedDashboardShell() {
    if (!window.Obsidianscout || typeof Obsidianscout.getCachedData !== "function") {
        return false;
    }
    const cachedMe = Obsidianscout.getCachedData("/api/auth/me");
    const cachedUser = cachedMe ? (cachedMe.user || cachedMe) : null;
    if (cachedUser && cachedUser.username) {
        currentUser = cachedUser;
        populateHeroUserMeta(cachedUser);
        if (typeof Obsidianscout.setUserBadge === "function") {
            Obsidianscout.setUserBadge(cachedUser);
        }
    }

    const currentTeam = cachedUser && cachedUser.teamNumber ? cachedUser.teamNumber : null;
    const summaryUrl = currentTeam ? `/api/summary?teamNumber=${encodeURIComponent(currentTeam)}` : "/api/summary";
    const cachedSummary = Obsidianscout.getCachedData(summaryUrl) || (currentTeam ? Obsidianscout.getCachedData("/api/summary") : null);
    const cachedSettingsResp = Obsidianscout.getCachedData("/api/settings");
    const cachedSettings = cachedSettingsResp ? (cachedSettingsResp.settings || cachedSettingsResp) : null;

    if (!cachedSummary || !cachedSettings) {
        return false;
    }

    currentSettings = cachedSettings;
    currentEventKey = Obsidianscout.resolveEventKey(cachedSettings) || "";

    const eventBadge = document.getElementById("dash-active-event-badge");
    if (eventBadge) {
        eventBadge.textContent = currentEventKey
            ? `Event: ${currentEventKey.toUpperCase()}`
            : t("dashboard.not_set", "No Event Set");
    }

    populateMetrics(cachedSummary);
    populateEventContext(cachedSettings, currentEventKey);
    renderEventExternalLinks(cachedSettings, currentEventKey);
    return true;
}

function primeBootstrapCaches(data) {
    if (!data || !data.user || !window.Obsidianscout) return;
    const prime = Obsidianscout.primeHttpCache;
    if (typeof prime === "function") {
        prime("/api/auth/me", { user: data.user, features: data.features || [], termsAccepted: data.termsAccepted });
        if (data.settings) {
            prime("/api/settings", { settings: data.settings });
        }
        const teamNum = data.user.teamNumber;
        const summaryUrl = teamNum ? `/api/summary?teamNumber=${encodeURIComponent(teamNum)}` : "/api/summary";
        if (data.summary) {
            prime(summaryUrl, data.summary);
        }
        if (Array.isArray(data.banners)) {
            prime("/api/banners", data.banners);
        }
        if (Array.isArray(data.pinnedPages)) {
            prime("/api/user/preferences/pinned-pages", { pages: data.pinnedPages });
        }
        if (data.syncStatus) {
            prime("/api/integrations/sync/status", data.syncStatus);
        }
    }
    if (typeof Obsidianscout.markLoginStatus === "function") {
        Obsidianscout.markLoginStatus(true);
    }
    if (data.settings && typeof Obsidianscout.applyCustomTheme === "function") {
        try {
            Obsidianscout.applyCustomTheme(data.settings);
        } catch (_) {}
    }
}

document.addEventListener("DOMContentLoaded", async () => {
    Obsidianscout.initTheme();
    dashboardContainer = document.getElementById("dashboard-dynamic-container");
    if (dashboardContainer) {
        originalDashboardHTML = dashboardContainer.innerHTML;
    }

    // Paint hero username, badges, and KPI metrics synchronously from cache on frame 1.
    hasRenderedFromCache = paintCachedDashboardShell();
    setupTeamLookup();

    let bootstrapData = null;
    const publicView = typeof Obsidianscout.isPublicMode === "function" && Obsidianscout.isPublicMode();
    if (!publicView) {
        try {
            bootstrapData = await Obsidianscout.request("/api/dashboard/bootstrap", { noCache: true });
            if (bootstrapData && bootstrapData.user) {
                primeBootstrapCaches(bootstrapData);
            }
        } catch (err) {
            // 401 or transient/rolling-deploy 404/offline: fall back to requireAuth() + standard requests.
            bootstrapData = null;
        }
    }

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

    // Update Hero Section User Metadata with fresh data
    populateHeroUserMeta(me);

    await loadDashboardData(bootstrapData);

    // Wire quick team lookup search
    setupTeamLookup();

    Obsidianscout.liveRefresh(["scouting", "pit-scouting", "qual-scouting", "schedule", "rankings", "assignments"], async () => {
        if (!document.getElementById("sync-status")) return;
        await refreshSummary();
        await refreshSyncStatus();
        if (currentEventKey) await loadUpcomingMatches(currentEventKey);
    }, { minIntervalMs: 10000 });

    // Setup background auto-sync refresh interval
    setInterval(async () => {
        if (document.hidden || !currentUser) {
            return;
        }
        const syncStatus = document.getElementById("sync-status");
        if (!syncStatus) return;
        try {
            await refreshSummary();
            await refreshSyncStatus();
        } catch (e) {
            console.warn("Background auto-sync update failed", e);
        }
    }, AUTO_SYNC_MS);
});

function populateHeroUserMeta(user) {
    const usernameEl = document.getElementById("dash-username");
    if (usernameEl) {
        usernameEl.textContent = user.username || "Scout";
    }

    const teamBadge = document.getElementById("dash-team-badge");
    if (teamBadge) {
        teamBadge.textContent = `Team ${user.teamNumber || ""}`;
    }

    const programBadge = document.getElementById("dash-program-badge");
    if (programBadge) {
        programBadge.textContent = user.program || "FRC";
    }

    const roleBadge = document.getElementById("dash-role-badge");
    if (roleBadge) {
        const roleLabel = user.role === "SUPERADMIN"
            ? "Site Admin"
            : (user.role ? user.role.charAt(0) + user.role.slice(1).toLowerCase() : "Scout");
        roleBadge.textContent = roleLabel;
    }
}

async function loadDashboardData(bootstrapData = null) {
    if (!dashboardContainer) return;
    const showSpinner = !hasRenderedFromCache && !bootstrapData;
    if (showSpinner) {
        Obsidianscout.showLoadingSpinner(dashboardContainer, t("status.loading", t('dashboard.loading_dashboard_data', "Loading dashboard data...")));
    }
    try {
        try {
            localStorage.removeItem("obsidian-dashboard-team");
        } catch (_) {}

        const currentTeam = currentUser && currentUser.teamNumber ? currentUser.teamNumber : null;
        const summaryUrl = currentTeam ? `/api/summary?teamNumber=${encodeURIComponent(currentTeam)}` : "/api/summary";

        let summary, settingsResponse, status;
        if (bootstrapData && bootstrapData.summary && bootstrapData.settings) {
            summary = bootstrapData.summary;
            settingsResponse = { settings: bootstrapData.settings };
            status = bootstrapData.syncStatus || null;
        } else {
            [summary, settingsResponse, status] = await Promise.all([
                Obsidianscout.request(summaryUrl),
                Obsidianscout.request("/api/settings"),
                Obsidianscout.request("/api/integrations/sync/status").catch(() => null)
            ]);
        }

        if (showSpinner) {
            dashboardContainer.innerHTML = originalDashboardHTML;
            setupTeamLookup();
        }

        const settings = settingsResponse ? (settingsResponse.settings || settingsResponse) : {};
        currentSettings = settings;
        currentEventKey = Obsidianscout.resolveEventKey(settings) || "";

        // Update active event badge in Hero header
        const eventBadge = document.getElementById("dash-active-event-badge");
        if (eventBadge) {
            if (currentEventKey) {
                eventBadge.textContent = `Event: ${currentEventKey.toUpperCase()}`;
            } else {
                eventBadge.textContent = t("dashboard.not_set", "No Event Set");
            }
        }

        // Populate KPI Metrics
        populateMetrics(summary);

        // Populate Event Context details
        populateEventContext(settings, currentEventKey);

        // Populate External Links for active event
        renderEventExternalLinks(settings, currentEventKey);

        hasRenderedFromCache = true;

        // Setup Sync Station immediately without blocking on upcoming matches
        setupSyncStation(status);

        // Load and render upcoming matches concurrently
        loadUpcomingMatches(currentEventKey).catch((err) => {
            console.warn("Failed to load upcoming matches:", err);
        });

        if (!languageChangeBound) {
            languageChangeBound = true;
            window.addEventListener("obsidianscout:languagechange", async () => {
                await refreshSummary();
                await refreshSyncStatus();
            });
        }

    } catch (error) {
        console.error("Failed to load dashboard data:", error);
        if (!hasRenderedFromCache) {
            Obsidianscout.showRetryButton(
                dashboardContainer,
                t("status.load_failed", t('dashboard.failed_to_load_dashboard_data', "Failed to load dashboard data: ")) + error.message,
                loadDashboardData
            );
        }
    }
}

function populateMetrics(summary) {
    const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = Number(val || 0).toLocaleString();
    };

    setVal("summary-entries", summary.entries);
    setVal("summary-pit-entries", summary.pitEntries);
    setVal("summary-qual-entries", summary.qualEntries);
    setVal("summary-teams", summary.teams);
    setVal("summary-matches", summary.matches);
    setVal("summary-events", summary.events);
}

function getEffectiveSourceLabel(settings, user) {
    const isFtc = (user && user.program === "FTC") || (settings && settings.program === "FTC");
    const apiKeys = (settings && settings.apiKeys) || {};
    const hasTba = Boolean(apiKeys.tbaKey && apiKeys.tbaKey.trim());
    const hasFirst = Boolean(apiKeys.firstUsername && apiKeys.firstUsername.trim() && apiKeys.firstKey && apiKeys.firstKey.trim());

    // Matches the sources sync actually uses: FTC Scout always (no key), FIRST/TBA when keys are set.
    if (isFtc) {
        return hasFirst ? "Both (FTC Scout + FIRST)" : "FTC Scout";
    }
    if (hasTba && hasFirst) return "Both (TBA + FIRST)";
    if (hasFirst) return "FIRST";
    if (hasTba) return "TBA";
    return "No API keys";
}

function populateEventContext(settings, eventKey) {
    const yearEl = document.getElementById("summary-year");
    if (yearEl) yearEl.textContent = settings.year || "-";

    const eventEl = document.getElementById("summary-event");
    if (eventEl) eventEl.textContent = eventKey || t("dashboard.not_set", "Not set");

    const tzEl = document.getElementById("summary-timezone");
    if (tzEl) {
        tzEl.textContent = "-";
        Obsidianscout.getEventTimezone(eventKey).then(tz => {
            tzEl.textContent = localizeTimezone(tz) || "UTC";
        }).catch(() => {
            tzEl.textContent = "UTC";
        });
    }

    const sourceEl = document.getElementById("summary-source");
    if (sourceEl) {
        sourceEl.textContent = getEffectiveSourceLabel(settings, currentUser);
    }
}

function renderEventExternalLinks(settings, eventKey) {
    const container = document.getElementById("event-external-links");
    if (!container) return;
    container.innerHTML = "";

    if (!eventKey) return;

    const isFtc = currentUser && currentUser.program === "FTC";

    if (isFtc) {
        // FTC Links
        const ftcScoutLink = document.createElement("a");
        ftcScoutLink.className = "event-link-pill";
        ftcScoutLink.href = `https://ftcscout.org/events/${settings.year || ""}/${eventKey}`;
        ftcScoutLink.target = "_blank";
        ftcScoutLink.rel = "noopener noreferrer";
        ftcScoutLink.textContent = "FTC Scout ↗";
        container.appendChild(ftcScoutLink);

        const firstLink = document.createElement("a");
        firstLink.className = "event-link-pill";
        firstLink.href = `https://ftc-events.firstinspires.org/${settings.year || ""}/${eventKey}`;
        firstLink.target = "_blank";
        firstLink.rel = "noopener noreferrer";
        firstLink.textContent = "FIRST FTC Events ↗";
        container.appendChild(firstLink);
    } else {
        // FRC Links
        const tbaLink = document.createElement("a");
        tbaLink.className = "event-link-pill";
        tbaLink.href = `https://www.thebluealliance.com/event/${eventKey}`;
        tbaLink.target = "_blank";
        tbaLink.rel = "noopener noreferrer";
        tbaLink.textContent = "The Blue Alliance ↗";
        container.appendChild(tbaLink);

        if (Obsidianscout.statboticsOn && Obsidianscout.statboticsOn()) {
            const statboticsLink = document.createElement("a");
            statboticsLink.className = "event-link-pill";
            statboticsLink.href = `https://www.statbotics.io/event/${eventKey}`;
            statboticsLink.target = "_blank";
            statboticsLink.rel = "noopener noreferrer";
            statboticsLink.textContent = "Statbotics EPA ↗";
            container.appendChild(statboticsLink);
        }

        const eventCode = eventKey.replace(/^\d{4}/, "");
        if (eventCode) {
            const firstLink = document.createElement("a");
            firstLink.className = "event-link-pill";
            firstLink.href = `https://frc-events.firstinspires.org/${settings.year || ""}/${eventCode.toUpperCase()}`;
            firstLink.target = "_blank";
            firstLink.rel = "noopener noreferrer";
            firstLink.textContent = "FIRST FRC Events ↗";
            container.appendChild(firstLink);
        }
    }
}

function isEventPassedPlusOneDay(event) {
    if (Array.isArray(event)) {
        event = event.find(e => e && e.eventKey && currentEventKey && e.eventKey.toLowerCase() === currentEventKey.toLowerCase()) || event[0];
    }
    if (!event) return false;

    // Check year: if event year is prior to current calendar year, it has passed
    const currentYear = new Date().getFullYear();
    if (event.year && typeof event.year === "number" && event.year < currentYear) {
        return true;
    }

    // End of the day after endDate
    if (event.endDate) {
        const datePart = event.endDate.split("T")[0]; // YYYY-MM-DD
        const parts = datePart.split("-").map(p => parseInt(p, 10));
        if (parts.length >= 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
            const cutoff = new Date(parts[0], parts[1] - 1, parts[2] + 1, 23, 59, 59, 999);
            return Date.now() > cutoff.getTime();
        }
    }

    // Fallback if endDate missing but startDate present: event is passed 7 days after start
    if (event.startDate) {
        const datePart = event.startDate.split("T")[0];
        const parts = datePart.split("-").map(p => parseInt(p, 10));
        if (parts.length >= 3 && !isNaN(parts[0]) && !isNaN(parts[1]) && !isNaN(parts[2])) {
            const cutoff = new Date(parts[0], parts[1] - 1, parts[2] + 7, 23, 59, 59, 999);
            return Date.now() > cutoff.getTime();
        }
    }

    return false;
}

async function loadUpcomingMatches(eventKey) {
    const container = document.getElementById("dash-matches-container");
    if (!container) return;

    if (!eventKey) {
        container.innerHTML = `<div class="dash-matches-empty">${t("dashboard.no_upcoming_matches", "No upcoming matches")}</div>`;
        return;
    }

    try {
        // Fetch event metadata and matches in parallel
        const [eventRecord, matches] = await Promise.all([
            Obsidianscout.request(`/api/events?eventKey=${encodeURIComponent(eventKey)}`).catch((e) => {
                console.debug("Could not fetch event record for date check:", e);
                return null;
            }),
            Obsidianscout.request(`/api/matches?eventKey=${encodeURIComponent(eventKey)}`)
        ]);

        if (isEventPassedPlusOneDay(eventRecord)) {
            container.innerHTML = `
                <div class="dash-matches-empty">
                    <p style="margin-bottom: 8px;">${t("dashboard.no_upcoming_matches", "No upcoming matches")}</p>
                </div>
            `;
            return;
        }
        if (!matches || matches.length === 0) {
            container.innerHTML = `
                <div class="dash-matches-empty">
                    <p style="margin-bottom: 8px;">${t("dashboard.no_upcoming_matches", "No upcoming matches")}</p>
                    ${Obsidianscout.isAdmin(currentUser.role) ? '<button class="btn btn-sm" id="btn-sync-empty-matches" type="button">Sync Matches</button>' : ''}
                </div>
            `;
            const syncBtn = document.getElementById("btn-sync-empty-matches");
            if (syncBtn) {
                syncBtn.addEventListener("click", () => runSync(syncBtn, "/api/integrations/sync/event", true));
            }
            return;
        }

        const ONE_DAY_MS = 24 * 60 * 60 * 1000;
        const nowMs = Date.now();
        const currentYear = new Date().getFullYear();

        function hasApiScore(m) {
            return (m.redScore !== null && m.redScore !== undefined && m.redScore >= 0 &&
                    m.blueScore !== null && m.blueScore !== undefined && m.blueScore >= 0);
        }

        // Filter for matches that the API does NOT have a score for, and check scheduled/actual dates
        const upcomingMatches = matches.filter(m => {
            // Exclude matches that already have an API score
            if (hasApiScore(m) || m.assumedPlayed) return false;

            // Check match time: if scheduled or actual time was more than 1 day in the past, it has already passed
            const matchTimestamp = (m.actualTime && m.actualTime > 0) ? m.actualTime : ((m.scheduledTime && m.scheduledTime > 0) ? m.scheduledTime : null);
            if (matchTimestamp) {
                const matchTimeMs = matchTimestamp * 1000;
                if (nowMs - matchTimeMs > ONE_DAY_MS) {
                    return false;
                }
            }

            // Check year: matches from past years are not upcoming
            const matchYear = parseInt(m.eventKey?.substring(0, 4), 10) || currentSettings?.year;
            if (matchYear && matchYear < currentYear) {
                return false;
            }

            return true;
        });

        if (upcomingMatches.length === 0) {
            container.innerHTML = `
                <div class="dash-matches-empty">
                    <p style="margin-bottom: 8px;">${t("dashboard.no_upcoming_matches", "No upcoming matches")}</p>
                    ${Obsidianscout.isAdmin(currentUser.role) ? '<button class="btn btn-sm" id="btn-sync-empty-matches" type="button">Sync Matches</button>' : ''}
                </div>
            `;
            const syncBtn = document.getElementById("btn-sync-empty-matches");
            if (syncBtn) {
                syncBtn.addEventListener("click", () => runSync(syncBtn, "/api/integrations/sync/event", true));
            }
            return;
        }

        // Sort matches by scheduledTime (if available) then compLevel and matchNumber
        const compOrder = { "qm": 1, "qf": 2, "sf": 3, "f": 4 };
        const sorted = [...upcomingMatches].sort((a, b) => {
            const timeA = (a.scheduledTime && a.scheduledTime > 0) ? a.scheduledTime : null;
            const timeB = (b.scheduledTime && b.scheduledTime > 0) ? b.scheduledTime : null;

            if (timeA && timeB) {
                if (timeA !== timeB) return timeA - timeB;
            } else if (timeA && !timeB) {
                return -1;
            } else if (!timeA && timeB) {
                return 1;
            }

            const levelA = compOrder[a.compLevel?.toLowerCase()] || 99;
            const levelB = compOrder[b.compLevel?.toLowerCase()] || 99;
            if (levelA !== levelB) return levelA - levelB;

            const setA = a.setNumber || 0;
            const setB = b.setNumber || 0;
            if (setA !== setB) return setA - setB;

            return (a.matchNumber || 0) - (b.matchNumber || 0);
        });

        // Take up to 5 upcoming matches
        const displayMatches = sorted.slice(0, 5);

        container.innerHTML = "";
        displayMatches.forEach(match => {
            const card = document.createElement("div");
            card.className = "dash-match-card";

            const label = match.label || (match.compLevel ? `${match.compLevel.toUpperCase()} ${match.matchNumber || ""}` : `Match ${match.matchNumber || ""}`);

            let timeStr = "";
            const displayTimestamp = (match.predictedTime && match.predictedTime > 0) ? match.predictedTime : match.scheduledTime;
            if (displayTimestamp) {
                const d = new Date(displayTimestamp * 1000);
                timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                if (match.scheduleOffsetSeconds && match.predictedTime && match.scheduledTime && match.predictedTime !== match.scheduledTime) {
                    const offsetMins = Math.round(Number(match.scheduleOffsetSeconds) / 60);
                    if (Math.abs(offsetMins) >= 1) {
                        const isLate = offsetMins > 0;
                        const sign = isLate ? "+" : "";
                        timeStr += ` (${sign}${offsetMins}m)`;
                    }
                }
            }

            // Build Red Alliance HTML
            const redTeamsHtml = (match.redTeams || []).map(raw => {
                const num = cleanTeamNumber(raw);
                const eventParam = eventKey ? `&eventKey=${encodeURIComponent(eventKey)}` : "";
                return `<a href="/team?teamNumber=${encodeURIComponent(num)}${eventParam}" class="dash-team-pill" title="Team ${num}">${num}</a>`;
            }).join("");

            // Build Blue Alliance HTML
            const blueTeamsHtml = (match.blueTeams || []).map(raw => {
                const num = cleanTeamNumber(raw);
                const eventParam = eventKey ? `&eventKey=${encodeURIComponent(eventKey)}` : "";
                return `<a href="/team?teamNumber=${encodeURIComponent(num)}${eventParam}" class="dash-team-pill" title="Team ${num}">${num}</a>`;
            }).join("");

            const matchNumParam = match.matchNumber ? `&match=${match.matchNumber}` : "";
            const scoutHref = `/scout?event=${encodeURIComponent(eventKey)}${matchNumParam}`;
            const matchKeyVal = match.matchKey || match.matchNumber || "";
            const predictHref = `/predictor?match=${encodeURIComponent(matchKeyVal)}&matchKey=${encodeURIComponent(matchKeyVal)}&eventKey=${encodeURIComponent(eventKey)}`;

            card.innerHTML = `
                <div class="dash-match-meta">
                    <span class="dash-match-name">${label}</span>
                    <span class="dash-match-time">${timeStr || "Scheduled"}</span>
                </div>
                <div class="dash-match-alliances">
                    <div class="dash-alliance-group red">
                        <span>R:</span> ${redTeamsHtml || "—"}
                    </div>
                    <div class="dash-alliance-group blue">
                        <span>B:</span> ${blueTeamsHtml || "—"}
                    </div>
                </div>
                <div class="dash-match-actions">
                    <a href="${scoutHref}" class="dash-btn-mini" title="Scout match ${label}">${t("dashboard.scout_match_action", "Scout")}</a>
                    <a href="${predictHref}" class="dash-btn-mini" title="Predict match ${label}">${t("dashboard.predict_match_action", "Predict")}</a>
                </div>
            `;

            container.appendChild(card);
        });

    } catch (e) {
        console.warn("Failed to load upcoming matches preview:", e);
        container.innerHTML = `<div class="dash-matches-empty">${t("dashboard.no_upcoming_matches", "No upcoming matches")}</div>`;
    }
}

function setupTeamLookup() {
    const form = document.getElementById("dash-team-search-form");
    if (!form || form.dataset.bound) return;
    form.dataset.bound = "true";

    form.addEventListener("submit", (e) => {
        e.preventDefault();
        const input = document.getElementById("dash-team-input");
        const val = input ? input.value.trim() : "";
        if (!val) return;
        const num = parseInt(val, 10);
        if (isNaN(num)) return;
        const eventParam = currentEventKey ? `&eventKey=${encodeURIComponent(currentEventKey)}` : "";
        window.location.href = `/team?teamNumber=${encodeURIComponent(num)}${eventParam}`;
    });
}

function setupSyncStation(status) {
    const syncAll = document.getElementById("sync-all");
    const syncEvent = document.getElementById("sync-event");
    const syncStats = document.getElementById("sync-stats");
    const syncStatus = document.getElementById("sync-status");

    const isAdmin = currentUser && Obsidianscout.isAdmin(currentUser.role);

    if (!isAdmin) {
        if (syncAll) syncAll.disabled = true;
        if (syncEvent) syncEvent.disabled = true;
        if (syncStats) syncStats.disabled = true;
        if (syncStatus) {
            syncStatus.textContent = t("dashboard.admin_sync_required", "Admin access required to sync.");
        }
    } else {
        if (status) {
            applySyncStatusToDOM(status);
        }
        if (syncAll) {
            syncAll.addEventListener("click", () =>
                runSync(syncAll, "/api/integrations/sync/all", true)
            );
        }
        if (syncEvent) {
            syncEvent.addEventListener("click", () =>
                runSync(syncEvent, "/api/integrations/sync/event", true)
            );
        }
        if (syncStats) {
            syncStats.addEventListener("click", () =>
                runSync(syncStats, "/api/integrations/sync/stats", true)
            );
        }
    }
}

async function refreshSummary() {
    try {
        const currentTeam = currentUser && currentUser.teamNumber ? currentUser.teamNumber : null;
        const summaryUrl = currentTeam ? `/api/summary?teamNumber=${encodeURIComponent(currentTeam)}` : "/api/summary";

        const [summary, settingsResponse] = await Promise.all([
            Obsidianscout.request(summaryUrl),
            Obsidianscout.request("/api/settings")
        ]);
        const settings = settingsResponse.settings;

        populateMetrics(summary);
        populateEventContext(settings, Obsidianscout.resolveEventKey(settings));
    } catch (e) {
        console.warn("Failed to refresh summary:", e);
    }
}

async function refreshSyncStatus() {
    try {
        const status = await Obsidianscout.request("/api/integrations/sync/status");
        applySyncStatusToDOM(status);
    } catch (e) {
        const syncStatus = document.getElementById("sync-status");
        if (syncStatus) {
            syncStatus.textContent = t("dashboard.auto_sync_every", "Auto-sync every 7.5 min.");
        }
    }
}

function applySyncStatusToDOM(status) {
    const statusEl = document.getElementById("sync-status");
    const subtitleEl = document.getElementById("sync-subtitle");
    const indicatorEl = document.getElementById("dash-sync-indicator");

    if (!statusEl) return;

    if (indicatorEl) {
        indicatorEl.className = "dash-sync-indicator";
        if (status.syncInProgress) {
            indicatorEl.classList.add("syncing");
        } else if (status.lastSyncFailedTeams && status.lastSyncFailedTeams > 0) {
            indicatorEl.classList.add("error");
        }
    }

    if (status.syncInProgress) {
        statusEl.textContent = `${status.currentSyncLabel || "Sync"} in progress...`;
        if (subtitleEl) subtitleEl.textContent = "Pulling live match and team data";
        return;
    }

    if (status.lastSyncAt) {
        const when = new Date(status.lastSyncAt);
        const timeAgoStr = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        statusEl.textContent = `${t("dashboard.last_sync", "Last sync:")} ${timeAgoStr} (${when.toLocaleDateString()})`;

        if (status.lastSyncTeams !== null && status.lastSyncMatches !== null && status.lastSyncTeamCount !== null) {
            if (subtitleEl) {
                subtitleEl.textContent = formatTemplate(
                    t("dashboard.sync_summary", "Synced {teams} teams and {matches} matches for {teamCount} team(s)"),
                    {
                        teams: status.lastSyncTeams,
                        matches: status.lastSyncMatches,
                        teamCount: status.lastSyncTeamCount
                    }
                );
            }
        } else if (status.lastSyncError === null) {
            if (subtitleEl) subtitleEl.textContent = t("dashboard.sync_no_teams", "No teams configured for auto-sync.");
        }
    } else {
        statusEl.textContent = t("dashboard.auto_sync_every", "Auto-sync every 7.5 min.");
        if (subtitleEl) subtitleEl.textContent = "Background worker running";
    }

    if (status.lastSyncFailedTeams && status.lastSyncFailedTeams > 0 && subtitleEl) {
        subtitleEl.textContent += ` • ${formatTemplate(t("dashboard.sync_failed_teams", "{count} team sync(s) failed"), { count: status.lastSyncFailedTeams })}`;
    }
}

async function runSync(button, path, refreshAfter) {
    button.disabled = true;
    const originalText = button.textContent;
    button.textContent = "Syncing...";

    const indicatorEl = document.getElementById("dash-sync-indicator");
    if (indicatorEl) indicatorEl.classList.add("syncing");

    try {
        const response = await Obsidianscout.request(path, { method: "POST" });
        Obsidianscout.showToast(response.message || t("dashboard.sync_complete", "Sync complete"), "success");
        if (refreshAfter) {
            await refreshSummary();
            await refreshSyncStatus();
            if (currentEventKey) {
                await loadUpcomingMatches(currentEventKey);
            }
        }
    } catch (error) {
        Obsidianscout.showToast(error.message || t("dashboard.sync_failed", "Sync failed"), "error");
    } finally {
        button.disabled = false;
        button.textContent = originalText;
        if (indicatorEl) indicatorEl.classList.remove("syncing");
    }
}
