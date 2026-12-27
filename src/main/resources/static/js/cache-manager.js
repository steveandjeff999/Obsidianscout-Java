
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

    // Guests only have the entries still on this device: nothing is kept about the ones they already sent.
    const isGuest = Obsidianscout.isGuestMode();
    if (isGuest) {
        const retitle = (from, key, fallback) => {
            const el = document.querySelector(`[data-i18n="${from}"]`);
            if (!el) return;
            el.dataset.i18n = key;
            el.textContent = t(key, fallback);
        };
        retitle("cache-manager.data_cache_manager", "guest.page.local", "Local data");
        retitle("cache-manager.view_upload_exportimport_or_de", "guest.local_intro", "Entries you saved on this device that haven't reached the team yet. Upload them, or show their QR codes to a team member.");
        document.querySelectorAll("#filter-type option[value^='prescout']").forEach((option) => option.remove());
    }

    // Cache config mapping
    const cacheConfigs = Obsidianscout.CACHE_CONFIGS;

    // Tab Elements
    const tabBtnPending = document.getElementById("tab-btn-pending");
    const tabBtnHistory = document.getElementById("tab-btn-history");
    const sectionPending = document.getElementById("section-pending");
    const sectionHistory = document.getElementById("section-history");
    const pendingBadgeTotal = document.getElementById("pending-badge-total");
    const historyBadgeTotal = document.getElementById("history-badge-total");

    // Modal elements
    const modalBackdrop = document.getElementById("payload-modal-backdrop");
    const modalTitle = document.getElementById("payload-modal-title");
    const modalContent = document.getElementById("payload-modal-body-content");
    const modalCloseBtn = document.getElementById("payload-modal-close-btn");
    const modalCloseFooterBtn = document.getElementById("payload-modal-close-footer-btn");

    function showPayloadModal(title, data) {
        modalTitle.textContent = title;
        modalContent.textContent = JSON.stringify(data, null, 2);
        modalBackdrop.classList.add("show");
    }

    function closePayloadModal() {
        modalBackdrop.classList.remove("show");
    }

    modalCloseBtn.addEventListener("click", closePayloadModal);
    modalCloseFooterBtn.addEventListener("click", closePayloadModal);

    // =========================================================================
    // TAB SWITCHING
    // =========================================================================
    let activeTab = "history";

    function switchTab(tab) {
        activeTab = tab;
        if (tab === "pending") {
            tabBtnPending.classList.add("active");
            tabBtnHistory.classList.remove("active");
            sectionPending.classList.remove("hidden");
            sectionHistory.classList.add("hidden");
            loadAndRenderPendingEntries();
        } else {
            tabBtnHistory.classList.add("active");
            tabBtnPending.classList.remove("active");
            sectionHistory.classList.remove("hidden");
            sectionPending.classList.add("hidden");
            loadAndRenderHistoryEntries();
        }
    }

    tabBtnPending.addEventListener("click", () => { switchTab("pending"); runServerCheck(); });
    tabBtnHistory.addEventListener("click", () => { switchTab("history"); runServerCheck(); });

    // =========================================================================
    // SECTION 1: PENDING OFFLINE CACHE
    // =========================================================================
    const emptyNotice = document.getElementById("cache-empty-notice");
    const tableContainer = document.getElementById("cache-table-container");
    const entriesBody = document.getElementById("cache-entries-body");

    // Pending Filters
    const filterType = document.getElementById("filter-type");
    const filterTeam = document.getElementById("filter-team");
    const filterEvent = document.getElementById("filter-event");

    // Pending Actions
    const btnSyncAll = document.getElementById("btn-sync-all");
    const btnExportCache = document.getElementById("btn-export-cache");
    const btnImportCache = document.getElementById("btn-import-cache");
    const btnClearCache = document.getElementById("btn-clear-cache");
    const fileImportInput = document.getElementById("cache-import-file");

    function updatePendingStats() {
        const stats = {
            "match": "pending_scouting_entries",
            "pit": "pending_pit_scouting_entries",
            "qual": "pending_qualitative_entries",
            "prescout-match": "pending_prescout_scouting_entries",
            "prescout-pit": "pending_prescout_pit_scouting_entries",
            "prescout-qual": "pending_prescout_qualitative_entries"
        };

        let grandTotal = 0;
        for (const statId in stats) {
            const key = stats[statId];
            const count = Obsidianscout.readPendingQueue(key).length;
            grandTotal += count;
            const el = document.getElementById(`count-${statId}`);
            if (el) el.textContent = count;
        }

        if (pendingBadgeTotal) {
            pendingBadgeTotal.textContent = grandTotal;
        }
        setQrStackCount("pending", grandTotal);
    }

    function renderRejectedEntries() {
        const host = document.getElementById("rejected-entries");
        if (!host || typeof Obsidianscout.getFailedEntries !== "function") return;
        const failed = Obsidianscout.getFailedEntries();
        if (!failed.length) {
            host.classList.add("hidden");
            host.innerHTML = "";
            return;
        }
        host.classList.remove("hidden");
        const esc = Obsidianscout.escapeHtml;
        const rows = failed.map((f, i) => {
            const d = (f.item && f.item.data) || f.item || {};
            const label = (cacheConfigs[f.type] && cacheConfigs[f.type].label) || f.type;
            const what = [d.targetTeamNumber ? `Team ${d.targetTeamNumber}` : "", d.matchKey || (d.matchNumber ? `Match ${d.matchNumber}` : "")].filter(Boolean).join(" · ");
            return `<li class="rejected-entry">
                <div><strong>${esc(label)}</strong> ${esc(what)}</div>
                <div class="muted">HTTP ${esc(f.status)}: ${esc(f.message || "")}</div>
                <div class="row gap-12">
                    <button type="button" class="btn ghost" data-rejected-action="retry" data-index="${esc(f.failedId || String(i))}">Retry</button>
                    <button type="button" class="btn danger" data-rejected-action="discard" data-index="${esc(f.failedId || String(i))}">Discard</button>
                </div>
            </li>`;
        }).join("");
        host.innerHTML = `<div class="banner-item banner-danger"><div class="banner-body">
            <div class="banner-message">${Obsidianscout.faIcon("circle-xmark", 15)} ${failed.length} saved ${failed.length === 1 ? "entry was" : "entries were"} rejected by the server</div>
            <ul class="sync-status-list">${rows}</ul></div></div>`;
    }

    document.addEventListener("click", async (e) => {
        const btn = e.target.closest("[data-rejected-action]");
        if (!btn) return;
        const index = btn.dataset.index;
        let done = null;
        if (btn.dataset.rejectedAction === "retry") {
            done = Promise.resolve(Obsidianscout.retryFailedEntry(index)).then((ok) => {
                if (ok === false) Obsidianscout.showToast("Couldn't move the entry back: this device is out of storage.", "error");
            });
        } else if (await window.Obsidianscout.confirmDialog("Discard this entry? It will not be uploaded.", { danger: true })) {
            done = Promise.resolve(Obsidianscout.discardFailedEntry(index));
        }
        if (done) done.finally(() => loadAndRenderPendingEntries());
    });

    function loadAndRenderPendingEntries() {
        updatePendingStats();
        renderRejectedEntries();

        let allEntries = [];

        // Read all 6 caches
        for (const type in cacheConfigs) {
            const config = cacheConfigs[type];
            const pending = Obsidianscout.readPendingQueue(config.key);
            pending.forEach((item, index) => {
                const itemData = item.data || item;
                allEntries.push({
                    type: type,
                    index: index,
                    config: config,
                    item: item,
                    itemData: itemData,
                    eventKey: itemData.eventKey || "",
                    teamNumber: itemData.targetTeamNumber || itemData.teamNumber || "",
                    matchKey: itemData.matchKey || itemData.matchNumber || "",
                    createdAt: item.createdAt || itemData.createdAt || ""
                });
            });
        }

        // Apply filters
        const typeVal = filterType.value;
        const teamVal = filterTeam.value.trim();
        const eventVal = filterEvent.value.trim().toLowerCase();

        const filtered = allEntries.filter(entry => {
            if (typeVal && entry.type !== typeVal) return false;
            if (teamVal && String(entry.teamNumber) !== teamVal) return false;
            if (eventVal && !String(entry.eventKey).toLowerCase().includes(eventVal)) return false;
            return true;
        });

        // Sort newest first
        filtered.sort((a, b) => {
            if (a.createdAt && b.createdAt) {
                return new Date(b.createdAt) - new Date(a.createdAt);
            }
            if (a.createdAt) return -1;
            if (b.createdAt) return 1;
            return 0;
        });

        // Render table
        entriesBody.innerHTML = "";

        if (filtered.length === 0) {
            emptyNotice.classList.remove("hidden");
            tableContainer.classList.add("hidden");
            return;
        }

        emptyNotice.classList.add("hidden");
        tableContainer.classList.remove("hidden");

        filtered.forEach(entry => {
            const tr = document.createElement("tr");

            // Server status cell
            const tdStatus = document.createElement("td");
            const statusBadge = document.createElement("span");
            if (pendingOnServer.has(identityKey(serverIdentity(entry.type, entry.itemData)))) {
                // A copy reached the server another way; uploading this one just updates it.
                statusBadge.className = "badge-status badge-synced";
                statusBadge.textContent = "Already on Server";
            } else {
                statusBadge.className = "badge-status badge-pending";
                statusBadge.innerHTML = `⚠️ <span data-i18n="cache-manager.not_on_server">Not on Server</span>`;
            }
            tdStatus.appendChild(statusBadge);
            tr.appendChild(tdStatus);

            // Type cell
            const tdType = document.createElement("td");
            const badge = document.createElement("span");
            badge.className = `badge-type badge-${getBadgeClass(entry.type)}`;
            badge.textContent = entry.config.label;
            tdType.appendChild(badge);
            tr.appendChild(tdType);

            // Event cell
            const tdEvent = document.createElement("td");
            tdEvent.textContent = entry.eventKey.toUpperCase();
            tr.appendChild(tdEvent);

            // Team cell
            const tdTeam = document.createElement("td");
            tdTeam.textContent = entry.teamNumber;
            tr.appendChild(tdTeam);

            // Match cell
            const tdMatch = document.createElement("td");
            tdMatch.textContent = entry.matchKey ? String(entry.matchKey).toUpperCase() : "N/A";
            tr.appendChild(tdMatch);

            // Timestamp cell
            const tdTime = document.createElement("td");
            tdTime.textContent = entry.createdAt ? new Date(entry.createdAt).toLocaleString() : "Saved Offline";
            tr.appendChild(tdTime);

            // Actions cell
            const tdActions = document.createElement("td");
            tdActions.className = "action-cell";

            // Upload button
            const isOnline = (Obsidianscout && typeof Obsidianscout.isServerOnline === 'function') ? Obsidianscout.isServerOnline() : navigator.onLine;
            const btnSync = document.createElement("button");
            btnSync.className = "btn-mini sync";
            btnSync.textContent = "Upload";
            btnSync.disabled = !isOnline;
            btnSync.addEventListener("click", () => syncPendingEntry(entry));
            tdActions.appendChild(btnSync);

            // Generate QR Code button
            const btnQr = document.createElement("button");
            btnQr.className = "btn-mini qr";
            btnQr.textContent = "QR Code";
            btnQr.addEventListener("click", () => {
                const qrData = entry.item.data || entry.item;
                Obsidianscout.showQrModal(qrData, entry.config.label, entry.teamNumber, entry.matchKey);
                Obsidianscout.recordDeviceHistory({
                    action: "qr_generated",
                    formType: entry.type,
                    eventKey: entry.eventKey,
                    teamNumber: entry.teamNumber,
                    matchKey: entry.matchKey,
                    matchNumber: qrData.matchNumber || null,
                    scoutName: me ? me.username : null,
                    payload: qrData,
                    serverSynced: false
                });
            });
            tdActions.appendChild(btnQr);

            // View button
            const btnView = document.createElement("button");
            btnView.className = "btn-mini view";
            btnView.textContent = "View";
            btnView.addEventListener("click", () => showPayloadModal(`${entry.config.label} - Team ${entry.teamNumber}`, entry.item));
            tdActions.appendChild(btnView);

            // Delete button
            const btnDelete = document.createElement("button");
            btnDelete.className = "btn-mini delete";
            btnDelete.textContent = "Delete";
            btnDelete.addEventListener("click", () => deletePendingEntry(entry));
            tdActions.appendChild(btnDelete);

            tr.appendChild(tdActions);
            entriesBody.appendChild(tr);
        });
    }

    async function syncPendingEntry(entry) {
        const isOnline = (Obsidianscout && typeof Obsidianscout.isServerOnline === 'function') ? Obsidianscout.isServerOnline() : navigator.onLine;
        if (!isOnline) {
            Obsidianscout.showToast("Server is offline", "error");
            return;
        }

        try {
            // A queued edit of the scout's own entry replaces it (added instead if that entry is gone).
            const editId = entry.item && entry.item.entryId;
            const upload = (method, path) => Obsidianscout.request(path, { method, json: entry.item, background: true });
            if (editId) {
                try {
                    await upload("PUT", `${entry.config.endpoint}/${encodeURIComponent(editId)}`);
                } catch (error) {
                    if (!error || error.status !== 404) throw error;
                    await upload("POST", entry.config.endpoint);
                }
            } else {
                await upload("POST", entry.config.endpoint);
            }
            
            // Remove from cache
            await Obsidianscout.removePendingItem(entry.config.key, entry.item && entry.item.clientId);

            // Mark matching record as synced in device history
            try {
                Obsidianscout.markMatchingEntryAsSynced(entry.type, entry.eventKey, entry.teamNumber, entry.matchKey);
            } catch (e) {
                console.warn("Failed to mark history entry as synced:", e);
            }

            Obsidianscout.showToast("Entry uploaded successfully!", "success");
            Obsidianscout.updateConnectionStatus();
            loadAndRenderPendingEntries();
            updateHistoryStats();
        } catch (error) {
            console.error("Failed to sync entry:", error);
            Obsidianscout.showToast(error.message || "Failed to upload entry", "error");
        }
    }

    async function deletePendingEntry(entry) {
        if (await window.Obsidianscout.confirmDialog(`Are you sure you want to delete this cached ${entry.config.label} entry for Team ${entry.teamNumber}?`, { danger: true })) {
            await Obsidianscout.removePendingItem(entry.config.key, entry.item && entry.item.clientId);

            Obsidianscout.showToast("Entry deleted from cache", "success");
            Obsidianscout.updateConnectionStatus();
            loadAndRenderPendingEntries();
        }
    }

    btnSyncAll.addEventListener("click", async () => {
        const isOnline = (Obsidianscout && typeof Obsidianscout.isServerOnline === 'function') ? Obsidianscout.isServerOnline() : navigator.onLine;
        if (!isOnline) {
            Obsidianscout.showToast("Server is offline", "error");
            return;
        }

        Obsidianscout.setButtonLoading(btnSyncAll, true, "Uploading...");
        try {
            await Obsidianscout.syncOfflineEntries();
            loadAndRenderPendingEntries();
            updateHistoryStats();
        } catch (error) {
            console.error(error);
        } finally {
            Obsidianscout.setButtonLoading(btnSyncAll, false);
        }
    });

    btnExportCache.addEventListener("click", () => {
        const cacheData = {};
        let count = 0;

        for (const type in cacheConfigs) {
            const config = cacheConfigs[type];
            const pending = Obsidianscout.readPendingQueue(config.key);
            cacheData[config.key] = pending;
            count += pending.length;
        }

        if (count === 0) {
            Obsidianscout.showToast("No cached data to export", "info");
            return;
        }

        const dateStr = new Date().toISOString().slice(0, 10);
        Obsidianscout.downloadJson(cacheData, `obsidianscout_cache_backup_${dateStr}.json`);
    });

    btnImportCache.addEventListener("click", () => {
        fileImportInput.click();
    });

    fileImportInput.addEventListener("change", (e) => {
        const file = e.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = async function(evt) {
            try {
                const data = JSON.parse(evt.target.result);
                let importCount = 0;
                let notStored = 0;

                for (const key in data) {
                    const matchedConfig = Object.values(cacheConfigs).find(c => c.key === key);
                    if (matchedConfig && Array.isArray(data[key])) {
                        const existing = Obsidianscout.readPendingQueue(key).slice();
                        const toAdd = [];

                        data[key].forEach(newItem => {
                            if (!newItem || typeof newItem !== "object") return;
                            const isDuplicate = existing.some(oldItem => 
                                (oldItem.data?.eventKey || oldItem.eventKey) === (newItem.data?.eventKey || newItem.eventKey) &&
                                (oldItem.data?.targetTeamNumber || oldItem.targetTeamNumber) === (newItem.data?.targetTeamNumber || newItem.targetTeamNumber) &&
                                (oldItem.data?.matchKey || oldItem.matchKey) === (newItem.data?.matchKey || newItem.matchKey)
                            );
                            if (!isDuplicate) {
                                existing.push(newItem);
                                toAdd.push(newItem);
                            }
                        });

                        if (toAdd.length) {
                            if (await Obsidianscout.enqueueOfflineEntries(key, toAdd)) importCount += toAdd.length;
                            else notStored += toAdd.length;
                        }
                    }
                }

                if (notStored) {
                    Obsidianscout.showToast(`${notStored} entries could NOT be imported: this device is out of storage.`, "error");
                }
                Obsidianscout.showToast(`Imported ${importCount} new entries from backup!`, "success");
                Obsidianscout.updateConnectionStatus();
                loadAndRenderPendingEntries();
            } catch (err) {
                console.error("Failed to parse import file:", err);
                Obsidianscout.showToast("Invalid cache JSON backup file", "error");
            }
            fileImportInput.value = "";
        };
        reader.readAsText(file);
    });

    btnClearCache.addEventListener("click", async () => {
        if (await window.Obsidianscout.confirmDialog("WARNING: Are you sure you want to delete ALL offline cached entries? These entries will NOT be uploaded to the server.", { danger: true })) {
            for (const type in cacheConfigs) {
                const config = cacheConfigs[type];
                await Obsidianscout.clearPendingQueue(config.key);
            }
            Obsidianscout.showToast("All cached entries cleared", "success");
            Obsidianscout.updateConnectionStatus();
            loadAndRenderPendingEntries();
        }
    });

    filterType.addEventListener("change", loadAndRenderPendingEntries);
    filterTeam.addEventListener("input", loadAndRenderPendingEntries);
    filterEvent.addEventListener("input", loadAndRenderPendingEntries);

    // =========================================================================
    // SECTION 2: DEVICE HISTORY & LOCAL BACKUP
    // =========================================================================
    const histEmptyNotice = document.getElementById("hist-empty-notice");
    const histTableContainer = document.getElementById("hist-table-container");
    const histEntriesBody = document.getElementById("hist-entries-body");

    // History Filters
    const histFilterStatus = document.getElementById("hist-filter-status");
    const histFilterAction = document.getElementById("hist-filter-action");
    const histFilterType = document.getElementById("hist-filter-type");
    const histFilterTeam = document.getElementById("hist-filter-team");
    const histFilterEvent = document.getElementById("hist-filter-event");

    // History Actions
    const btnExportHistory = document.getElementById("btn-export-history");
    const btnImportHistory = document.getElementById("btn-import-history");
    const btnClearHistory = document.getElementById("btn-clear-history");
    const historyImportInput = document.getElementById("history-import-file");

    function updateHistoryStats() {
        const history = Obsidianscout.getDeviceHistoryForAccount(me?.username, me?.id);
        const total = history.length;
        const unsynced = history.filter(e => !e.serverSynced).length;
        const synced = history.filter(e => e.serverSynced).length;
        const qrs = history.filter(e => e.action === "qr_generated").length;
        const exports = history.filter(e => e.action === "json_export").length;

        const countTotalEl = document.getElementById("hist-count-total");
        const countPendingEl = document.getElementById("hist-count-pending");
        const countSyncedEl = document.getElementById("hist-count-synced");
        const countQrEl = document.getElementById("hist-count-qr");
        const countExportEl = document.getElementById("hist-count-export");

        if (countTotalEl) countTotalEl.textContent = total;
        if (countPendingEl) countPendingEl.textContent = unsynced;
        if (countSyncedEl) countSyncedEl.textContent = synced;
        if (countQrEl) countQrEl.textContent = qrs;
        if (countExportEl) countExportEl.textContent = exports;

        if (historyBadgeTotal) {
            historyBadgeTotal.textContent = total;
        }
        setQrStackCount("history", unsynced);
    }

    function loadAndRenderHistoryEntries() {
        updateHistoryStats();

        const history = Obsidianscout.getDeviceHistoryForAccount(me?.username, me?.id);

        // Apply filters
        const statusVal = histFilterStatus.value;
        const actionVal = histFilterAction.value;
        const typeVal = histFilterType.value;
        const teamVal = histFilterTeam.value.trim();
        const eventVal = histFilterEvent.value.trim().toLowerCase();

        const normalizeType = (t) => {
            if (!t) return "";
            const s = String(t).toLowerCase().replace(/_/g, '-');
            if (s.includes('pit')) return s.includes('prescout') ? 'prescout-pit' : 'pit';
            if (s.includes('qual')) return s.includes('prescout') ? 'prescout-qual' : 'qual';
            if (s.includes('prescout')) return 'prescout-scout';
            return 'scout';
        };

        const targetNormalizedType = normalizeType(typeVal);

        const filtered = history.filter(entry => {
            if (statusVal === "unsynced" && entry.serverSynced) return false;
            if (statusVal === "synced" && !entry.serverSynced) return false;
            if (actionVal && entry.action !== actionVal) return false;
            if (typeVal && normalizeType(entry.formType) !== targetNormalizedType) return false;
            if (teamVal && String(entry.teamNumber) !== teamVal) return false;
            if (eventVal && !String(entry.eventKey).toLowerCase().includes(eventVal)) return false;
            return true;
        });

        histEntriesBody.innerHTML = "";

        if (filtered.length === 0) {
            histEmptyNotice.textContent = me?.username
                ? `No local scouting history found for account "${me.username}". Local records are private and auto-delete after 30 days.`
                : "Please log in to view local scouting history. Local records are private to each account.";
            histEmptyNotice.classList.remove("hidden");
            histTableContainer.classList.add("hidden");
            return;
        }

        histEmptyNotice.classList.add("hidden");
        histTableContainer.classList.remove("hidden");

        filtered.forEach(entry => {
            const tr = document.createElement("tr");

            // Server status cell
            const tdStatus = document.createElement("td");
            const statusBadge = document.createElement("span");
            if (entry.serverSynced) {
                statusBadge.className = "badge-status badge-synced";
                statusBadge.innerHTML = `✓ <span data-i18n="cache-manager.synced_to_server">Synced to Server</span>`;
            } else {
                statusBadge.className = "badge-status badge-pending";
                statusBadge.innerHTML = `⚠️ <span data-i18n="cache-manager.not_on_server">Not on Server</span>`;
            }
            tdStatus.appendChild(statusBadge);
            tr.appendChild(tdStatus);

            // Action & Form cell
            const tdType = document.createElement("td");
            const typeBadge = document.createElement("span");
            typeBadge.className = `badge-type badge-${getBadgeClass(entry.formType)}`;
            typeBadge.textContent = entry.formLabel || entry.formType;
            tdType.appendChild(typeBadge);

            const actionBadge = document.createElement("div");
            actionBadge.className = "badge-action";
            actionBadge.textContent = entry.actionLabel || entry.action;
            tdType.appendChild(actionBadge);
            tr.appendChild(tdType);

            // Event cell
            const tdEvent = document.createElement("td");
            tdEvent.textContent = (entry.eventKey || "").toUpperCase();
            tr.appendChild(tdEvent);

            // Team cell
            const tdTeam = document.createElement("td");
            tdTeam.textContent = entry.teamNumber || "N/A";
            tr.appendChild(tdTeam);

            // Match cell
            const tdMatch = document.createElement("td");
            tdMatch.textContent = entry.matchKey ? String(entry.matchKey).toUpperCase() : (entry.matchNumber ? `M#${entry.matchNumber}` : "N/A");
            tr.appendChild(tdMatch);

            // Device Timestamp cell
            const tdTime = document.createElement("td");
            tdTime.textContent = entry.timestamp ? new Date(entry.timestamp).toLocaleString() : "Unknown";
            tr.appendChild(tdTime);

            // Actions cell
            const tdActions = document.createElement("td");
            tdActions.className = "action-cell";

            // Generate QR Code button
            const btnQr = document.createElement("button");
            btnQr.className = "btn-mini qr";
            btnQr.textContent = "QR Code";
            btnQr.addEventListener("click", () => {
                Obsidianscout.showQrModal(entry.payload, entry.formLabel || "Scouting Data", entry.teamNumber, entry.matchKey);
            });
            tdActions.appendChild(btnQr);

            // Upload / Re-Upload button
            const isOnline = (Obsidianscout && typeof Obsidianscout.isServerOnline === 'function') ? Obsidianscout.isServerOnline() : navigator.onLine;
            const btnUpload = document.createElement("button");
            btnUpload.className = "btn-mini sync";
            btnUpload.textContent = entry.serverSynced ? "Re-Upload" : "Upload";
            btnUpload.disabled = !isOnline;
            btnUpload.addEventListener("click", () => uploadHistoryEntry(entry));
            tdActions.appendChild(btnUpload);

            // Export single JSON button
            const btnExport = document.createElement("button");
            btnExport.className = "btn-mini export";
            btnExport.textContent = "Export";
            btnExport.addEventListener("click", () => {
                const filename = `history_${entry.eventKey || 'event'}_team${entry.teamNumber || 'team'}_${entry.id}.json`;
                Obsidianscout.downloadJson(entry.payload, filename);
            });
            tdActions.appendChild(btnExport);

            // View Raw JSON button
            const btnView = document.createElement("button");
            btnView.className = "btn-mini view";
            btnView.textContent = "View";
            btnView.addEventListener("click", () => {
                showPayloadModal(`${entry.formLabel || 'Scouting'} - Team ${entry.teamNumber} (${entry.actionLabel})`, entry);
            });
            tdActions.appendChild(btnView);

            // Delete from history button
            const btnDelete = document.createElement("button");
            btnDelete.className = "btn-mini delete";
            btnDelete.textContent = "Delete";
            btnDelete.addEventListener("click", () => {
                tr.hidden = true;
                Obsidianscout.showUndoToast(Obsidianscout.t("cache_manager.record_removed", "Record removed from history"), {
                    undo: () => { tr.hidden = false; },
                    commit: () => {
                        Obsidianscout.deleteDeviceHistoryEntry(entry.id);
                        loadAndRenderHistoryEntries();
                    }
                });
            });
            tdActions.appendChild(btnDelete);

            tr.appendChild(tdActions);
            histEntriesBody.appendChild(tr);
        });
    }

    async function uploadHistoryEntry(entry) {
        const isOnline = (Obsidianscout && typeof Obsidianscout.isServerOnline === 'function') ? Obsidianscout.isServerOnline() : navigator.onLine;
        if (!isOnline) {
            Obsidianscout.showToast("Server is offline", "error");
            return;
        }

        // Robustly resolve config and endpoint
        let config = cacheConfigs[entry.formType];
        if (!config) {
            const formKey = String(entry.formType || "").toLowerCase().replace(/_/g, '-');
            if (formKey.includes('pit')) config = cacheConfigs[formKey.includes('prescout') ? 'prescout-pit-scouting' : 'pit-scouting'];
            else if (formKey.includes('qual')) config = cacheConfigs[formKey.includes('prescout') ? 'prescout-qual-scouting' : 'qual-scouting'];
            else if (formKey.includes('prescout')) config = cacheConfigs['prescout-scouting'];
            else config = cacheConfigs['match-scouting'];
        }
        const endpoint = config ? config.endpoint : "/api/scouting";

        try {
            // Prepare payload according to backend expectations
            const body = (entry.payload && entry.payload.data) ? entry.payload : { data: entry.payload };
            await Obsidianscout.request(endpoint, {
                method: "POST",
                json: body
            });

            // Mark as synced in history
            Obsidianscout.markEntryAsSynced(entry.id);

            // If an identical entry exists in the pending offline cache, remove it as well
            if (config && config.key) {
                try {
                    const pending = Obsidianscout.readPendingQueue(config.key);
                    const targetTeam = String(entry.teamNumber);
                    const targetEvent = String(entry.eventKey || "").toLowerCase();
                    const targetMatch = entry.matchKey ? String(entry.matchKey).toLowerCase() : null;

                    const matchIdx = pending.findIndex(item => {
                        const d = item.data || item;
                        const itemTeam = String(d.targetTeamNumber || d.teamNumber || "");
                        const itemEvent = String(d.eventKey || "").toLowerCase();
                        const itemMatch = d.matchKey ? String(d.matchKey).toLowerCase() : null;
                        return itemTeam === targetTeam && (!targetEvent || itemEvent === targetEvent) && (!targetMatch || itemMatch === targetMatch);
                    });

                    if (matchIdx >= 0) {
                        Obsidianscout.removePendingItem(config.key, pending[matchIdx].clientId);
                        Obsidianscout.updateConnectionStatus();
                    }
                } catch (e) {
                    console.warn("Failed to remove matching entry from pending cache:", e);
                }
            }

            Obsidianscout.showToast(`Uploaded to server successfully!`, "success");
            loadAndRenderHistoryEntries();
            updatePendingStats();
        } catch (error) {
            console.error("Failed to upload history entry:", error);
            Obsidianscout.showToast(error.message || "Failed to upload to server", "error");
        }
    }

    btnExportHistory.addEventListener("click", () => {
        const history = Obsidianscout.getDeviceHistoryForAccount(me?.username, me?.id);
        if (history.length === 0) {
            Obsidianscout.showToast("No history entries to export for this account", "info");
            return;
        }
        const dateStr = new Date().toISOString().slice(0, 10);
        Obsidianscout.downloadJson(history, `obsidianscout_${me?.username || 'user'}_history_backup_${dateStr}.json`);
    });

    btnImportHistory.addEventListener("click", () => {
        historyImportInput.click();
    });

    historyImportInput.addEventListener("change", (e) => {
        const file = e.target.files[0];
        if (!file) return;

        const reader = new FileReader();
        reader.onload = function(evt) {
            try {
                const data = JSON.parse(evt.target.result);
                const count = Obsidianscout.importDeviceHistory(data);
                Obsidianscout.showToast(`Imported ${count} history backup entries!`, "success");
                loadAndRenderHistoryEntries();
            } catch (err) {
                console.error("Failed to import history file:", err);
                Obsidianscout.showToast("Invalid history backup JSON file", "error");
            }
            historyImportInput.value = "";
        };
        reader.readAsText(file);
    });

    btnClearHistory.addEventListener("click", async () => {
        const userHistory = Obsidianscout.getDeviceHistoryForAccount(me?.username, me?.id);
        if (await window.Obsidianscout.confirmDialog(`WARNING: Are you sure you want to delete all ${userHistory.length} local history records for account "${me?.username || 'your account'}"? This action cannot be undone.`, { danger: true })) {
            Obsidianscout.clearDeviceHistory(me?.username);
            loadAndRenderHistoryEntries();
            Obsidianscout.showToast("Local device history cleared", "success");
        }
    });

    histFilterStatus.addEventListener("change", loadAndRenderHistoryEntries);
    histFilterAction.addEventListener("change", loadAndRenderHistoryEntries);
    histFilterType.addEventListener("change", loadAndRenderHistoryEntries);
    histFilterTeam.addEventListener("input", loadAndRenderHistoryEntries);
    histFilterEvent.addEventListener("input", loadAndRenderHistoryEntries);

    // =========================================================================
    // QR STACK: every entry not on the server, in one multi-part QR bundle
    // =========================================================================
    const SCANNER_TYPES = {
        "match": "scout",
        "pit": "pit-scout",
        "qual": "qual-scout",
        "prescout-match": "prescout-scout",
        "prescout-pit": "prescout-pit",
        "prescout-qual": "prescout-qual"
    };

    function setQrStackCount(which, count) {
        const countEl = document.getElementById(`qr-stack-${which}-count`);
        const btn = document.getElementById(`btn-qr-stack-${which}`);
        if (countEl) countEl.textContent = count;
        if (btn) btn.disabled = count === 0;
    }

    /**
     * Shows one QR bundle holding all the given entries. The scanner pages read its `entries` list and queue each
     * one under its own form type, so a single scan session uploads everything.
     * items: [{ formType, data, eventKey, teamNumber, matchKey }], newest first; repeats of the same entry are dropped.
     */
    function showQrStack(items) {
        const seen = new Set();
        const entries = [];
        items.forEach(item => {
            if (!item.data || typeof item.data !== "object") return;
            const data = JSON.parse(JSON.stringify(item.data));
            const team = data.targetTeamNumber || data.teamNumber || item.teamNumber;
            if (!team) return;
            data.targetTeamNumber = Number(team);
            if (!data.eventKey && item.eventKey) data.eventKey = item.eventKey;
            if (!data.matchKey && item.matchKey && typeof item.matchKey === "string") data.matchKey = item.matchKey;

            const type = SCANNER_TYPES[getBadgeClass(item.formType)];
            const key = [type, data.eventKey || "", data.targetTeamNumber, data.matchKey || data.matchNumber || ""].join("|").toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            entries.push({ type, data });
        });

        if (entries.length === 0) {
            Obsidianscout.showToast("No unuploaded entries to put in a QR stack", "info");
            return;
        }

        const teams = [...new Set(entries.map(e => e.data.targetTeamNumber))];
        Obsidianscout.showQrModal(
            { type: "bundle", scope: "QR Stack", entries },
            `QR Stack (${entries.length} ${entries.length === 1 ? "entry" : "entries"})`,
            teams.join(", ")
        );
    }

    document.getElementById("btn-qr-stack-pending").addEventListener("click", () => {
        const items = [];
        for (const type in cacheConfigs) {
            Obsidianscout.readPendingQueue(cacheConfigs[type].key).forEach(item => {
                const d = item.data || item;
                items.push({ formType: type, data: d, eventKey: d.eventKey, teamNumber: d.targetTeamNumber || d.teamNumber, matchKey: d.matchKey, createdAt: item.createdAt || d.createdAt || "" });
            });
        }
        items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
        showQrStack(items);
    });

    document.getElementById("btn-qr-stack-history").addEventListener("click", () => {
        const items = Obsidianscout.getDeviceHistoryForAccount(me?.username, me?.id)
            .filter(e => !e.serverSynced)
            .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0))
            .map(e => ({
                formType: e.formType,
                data: (e.payload && e.payload.data && typeof e.payload.data === "object") ? e.payload.data : e.payload,
                eventKey: e.eventKey,
                teamNumber: e.teamNumber,
                matchKey: e.matchKey
            }));
        showQrStack(items);
    });

    // =========================================================================
    // SERVER CHECK: finds records that reached the server another way (another device, a scanned QR, an auto
    // upload) and marks them as on the server, so they stop showing as local only.
    // =========================================================================
    const SERVER_LISTS = { match: "/api/scouting", pit: "/api/pit-scouting", qual: "/api/qual-scouting" };
    const SERVER_CHECK_MIN_GAP_MS = 20000;
    const SERVER_CHECK_INTERVAL_MS = 60000;
    // A guest's link may not read the team's entries, and what a guest sent leaves this page by itself.
    const canCheckServer = !isGuest;
    let serverCheckInFlight = null;
    let lastServerCheck = null; // { at, ok, found }
    const pendingOnServer = new Set(); // identityKey() of pending cache entries the server already has

    function historyData(e) {
        return (e.payload && e.payload.data && typeof e.payload.data === "object") ? e.payload.data : (e.payload || {});
    }

    /** "2026mitry_qm12" and "qm12" name the same match; a bare number is a match number, not a key. */
    function normMatchKey(key) {
        if (key == null) return "";
        const s = String(key).trim().toLowerCase();
        const i = s.lastIndexOf("_");
        const k = i >= 0 ? s.slice(i + 1) : s;
        return /^\d+$/.test(k) ? "" : k;
    }

    function matchNumOf(key, num) {
        const n = Number(num);
        if (n > 0) return n;
        if (key != null && /^\d+$/.test(String(key).trim())) return Number(key);
        const m = /^qm(\d+)$/.exec(normMatchKey(key));
        return m ? Number(m[1]) : 0;
    }

    /** What identifies a record on the server: form kind, prescout or not, team, event and match. */
    function serverIdentity(formType, data, extra = {}) {
        data = data || {};
        const team = Number(data.targetTeamNumber || data.teamNumber || extra.teamNumber) || 0;
        if (!team) return null;
        const badge = getBadgeClass(formType);
        const event = String(data.eventKey || extra.eventKey || "").trim();
        return {
            kind: badge.includes("pit") ? "pit" : (badge.includes("qual") ? "qual" : "match"),
            prescout: badge.startsWith("prescout"),
            team,
            event,
            matchKey: data.matchKey != null ? data.matchKey : extra.matchKey,
            matchNumber: data.matchNumber != null ? data.matchNumber : extra.matchNumber
        };
    }

    function identityKey(who) {
        if (!who) return "";
        const match = who.kind === "pit" ? "" : (normMatchKey(who.matchKey) || matchNumOf(who.matchKey, who.matchNumber) || "");
        return [who.kind, who.prescout, who.team, who.event.toLowerCase(), match].join("|");
    }

    function recordField(rec, keys) {
        for (const k of keys) {
            if (rec[k] != null && rec[k] !== "") return rec[k];
            if (rec.data && rec.data[k] != null && rec.data[k] !== "") return rec.data[k];
        }
        return null;
    }

    function sameMatch(aKey, aNum, bKey, bNum) {
        const ak = normMatchKey(aKey), bk = normMatchKey(bKey);
        if (ak && bk) return ak === bk;
        const an = matchNumOf(aKey, aNum), bn = matchNumOf(bKey, bNum);
        if (an && bn) return an === bn;
        // Only when this record names no match at all is team + event enough.
        return !ak && !an;
    }

    function isOnServer(who, records) {
        return records.some(rec => {
            if (!rec || typeof rec !== "object") return false;
            if (typeof rec.isPrescout === "boolean" && rec.isPrescout !== who.prescout) return false;
            if (Number(recordField(rec, ["targetTeamNumber", "teamNumber", "team_number"])) !== who.team) return false;
            const event = String(recordField(rec, ["eventKey", "event_key"]) || "").toLowerCase();
            if (event && who.event && event !== who.event.toLowerCase()) return false;
            if (who.kind === "pit") return true;
            return sameMatch(who.matchKey, who.matchNumber,
                recordField(rec, ["matchKey", "match_key"]), recordField(rec, ["matchNumber", "match_number"]));
        });
    }

    function isOnlineNow() {
        return (Obsidianscout && typeof Obsidianscout.isServerOnline === 'function') ? Obsidianscout.isServerOnline() : navigator.onLine;
    }

    function renderServerCheckStatus(checking) {
        let text;
        if (checking) text = "Checking the server for records uploaded another way...";
        else if (!lastServerCheck) text = isOnlineNow() ? "" : "Offline: statuses show what this device knows.";
        else if (!lastServerCheck.ok) text = "Couldn't reach the server for every form type; some statuses may be out of date.";
        else text = `Checked with the server at ${new Date(lastServerCheck.at).toLocaleTimeString()}.`;
        ["pending", "history"].forEach(which => {
            const el = document.getElementById(`server-check-status-${which}`);
            if (el) el.textContent = text;
            const btn = document.getElementById(`btn-check-server-${which}`);
            if (btn) btn.disabled = !!checking || !isOnlineNow();
        });
    }

    async function checkAgainstServer() {
        const unsynced = Obsidianscout.getDeviceHistoryForAccount(me?.username, me?.id)
            .filter(e => !e.serverSynced)
            .map(e => ({ id: e.id, who: serverIdentity(e.formType, historyData(e), e) }))
            .filter(l => l.who);
        const pending = [];
        for (const type in cacheConfigs) {
            Obsidianscout.readPendingQueue(cacheConfigs[type].key).forEach(item => {
                const who = serverIdentity(type, item.data || item);
                if (who) pending.push({ who });
            });
        }

        // One request per form kind and event, so only the events these records belong to are downloaded.
        const groupOf = (who) => `${who.kind}|${who.event}`;
        const groups = new Map();
        [...unsynced, ...pending].forEach(l => groups.set(groupOf(l.who), l.who));
        const records = new Map();
        let failed = 0;
        await Promise.all([...groups].map(async ([group, who]) => {
            const params = new URLSearchParams({ includePrescout: "true", all: "true" });
            if (who.event) params.set("eventKey", who.event);
            try {
                const res = await Obsidianscout.request(`${SERVER_LISTS[who.kind]}?${params}`, { skipEntryStore: true, noCache: true });
                records.set(group, Array.isArray(res) ? res : (res && Array.isArray(res.entries) ? res.entries : []));
            } catch (e) {
                failed++;
                console.warn("[Cache Manager] Server check failed for", group, e);
            }
        }));

        const onServer = (l) => records.has(groupOf(l.who)) && isOnServer(l.who, records.get(groupOf(l.who)));
        pendingOnServer.clear();
        pending.filter(onServer).forEach(l => pendingOnServer.add(identityKey(l.who)));
        const found = Obsidianscout.markEntriesAsSynced(unsynced.filter(onServer).map(l => l.id));

        lastServerCheck = { at: Date.now(), ok: failed === 0, found };
        updateHistoryStats();
        if (activeTab === "pending") loadAndRenderPendingEntries();
        else loadAndRenderHistoryEntries();
        return lastServerCheck;
    }

    /** Runs a server check unless one ran moments ago (a failed one is always retried). */
    function runServerCheck({ force = false } = {}) {
        if (!canCheckServer) return Promise.resolve(null);
        if (serverCheckInFlight) return serverCheckInFlight;
        if (!isOnlineNow()) {
            renderServerCheckStatus(false);
            return Promise.resolve(null);
        }
        if (!force && lastServerCheck && lastServerCheck.ok && Date.now() - lastServerCheck.at < SERVER_CHECK_MIN_GAP_MS) {
            return Promise.resolve(lastServerCheck);
        }
        renderServerCheckStatus(true);
        serverCheckInFlight = checkAgainstServer()
            .catch(e => {
                console.warn("[Cache Manager] Server check failed:", e);
                lastServerCheck = { at: Date.now(), ok: false, found: 0 };
                return lastServerCheck;
            })
            .finally(() => {
                serverCheckInFlight = null;
                renderServerCheckStatus(false);
            });
        return serverCheckInFlight;
    }

    ["pending", "history"].forEach(which => {
        const btn = document.getElementById(`btn-check-server-${which}`);
        if (!btn) return;
        btn.addEventListener("click", async () => {
            const result = await runServerCheck({ force: true });
            if (!result) {
                Obsidianscout.showToast("Server is offline", "error");
            } else if (!result.ok) {
                Obsidianscout.showToast("Couldn't reach the server for every form type. Try again.", "error");
            } else if (result.found > 0) {
                Obsidianscout.showToast(`${result.found} ${result.found === 1 ? "record was" : "records were"} already on the server`, "success");
            } else {
                Obsidianscout.showToast("Statuses match the server", "success");
            }
        });
    });

    setInterval(() => {
        if (document.visibilityState === "visible") runServerCheck();
    }, SERVER_CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") runServerCheck();
    });

    function getBadgeClass(type) {
        const t = String(type || "").toLowerCase().replace(/_/g, '-');
        if (t.includes('pit')) return t.includes('prescout') ? "prescout-pit" : "pit";
        if (t.includes('qual')) return t.includes('prescout') ? "prescout-qual" : "qual";
        if (t.includes('prescout')) return "prescout-match";
        return "match";
    }

    // =========================================================================
    // SYSTEM EVENTS
    // =========================================================================
    window.addEventListener("online", () => {
        if (activeTab === "pending") loadAndRenderPendingEntries();
        else loadAndRenderHistoryEntries();
        runServerCheck();
    });

    window.addEventListener("offline", () => {
        if (activeTab === "pending") loadAndRenderPendingEntries();
        else loadAndRenderHistoryEntries();
    });

    window.addEventListener("obsidianscout:offline-entries-synced", () => {
        updatePendingStats();
        updateHistoryStats();
        if (activeTab === "pending") loadAndRenderPendingEntries();
        else loadAndRenderHistoryEntries();
    });

    window.addEventListener("obsidianscout:device-history-changed", () => {
        updateHistoryStats();
        if (activeTab === "history") loadAndRenderHistoryEntries();
    });

    window.addEventListener("obsidianscout:connection-changed", () => {
        if (activeTab === "pending") loadAndRenderPendingEntries();
        else loadAndRenderHistoryEntries();
        runServerCheck();
    });

    /** Asks the service worker something and waits up to `ms` for the answer. */
    function askWorker(message, ms = 8000) {
        return new Promise((resolve) => {
            const worker = navigator.serviceWorker && navigator.serviceWorker.controller;
            if (!worker) { resolve(null); return; }
            const channel = new MessageChannel();
            const timer = setTimeout(() => resolve(null), ms);
            channel.port1.onmessage = (event) => { clearTimeout(timer); resolve(event.data || null); };
            try {
                worker.postMessage(message, [channel.port2]);
            } catch (e) {
                clearTimeout(timer);
                resolve(null);
            }
        });
    }

    /** Whether this device can open the app offline, and whether saved entries are stored durably. */
    async function renderShellStatus() {
        const host = document.getElementById("offline-readiness");
        if (!host) return;
        const esc = Obsidianscout.escapeHtml;
        const icon = (name) => Obsidianscout.faIcon(name, 15);
        const lines = [];
        let tone = "banner-success";

        const status = ("serviceWorker" in navigator) ? await askWorker({ type: "GET_SHELL_STATUS" }) : null;
        if (!("serviceWorker" in navigator)) {
            tone = "banner-danger";
            lines.push(`${icon("circle-xmark")} This browser can't keep the app for offline use. Use Chrome, Edge, Safari or Firefox, and open the site over https.`);
        } else if (!status) {
            tone = "banner-warning";
            lines.push(`${icon("triangle-exclamation")} Offline support is still installing. Reload this page once while online.`);
        } else if (status.missing && status.missing.length) {
            tone = "banner-warning";
            const pages = status.missing.filter((u) => !u.includes("."));
            const sample = status.missing.slice(0, 6).map(esc).join(", ") + (status.missing.length > 6 ? ", ..." : "");
            lines.push(`${icon("triangle-exclamation")} <strong>${status.missing.length} of ${status.total} app files aren't saved on this device</strong>${pages.length ? `, including ${pages.length} ${pages.length === 1 ? "page" : "pages"}` : ""}. Those won't open offline: ${sample}
                <div class="sync-status-actions"><button type="button" class="btn" id="btn-recache-missing">${icon("arrows-rotate")} Download them now</button></div>`);
        } else {
            lines.push(`${icon("circle-check")} <strong>Ready for offline use.</strong> All ${status.total} app files are saved on this device.`);
        }

        const mode = typeof Obsidianscout.storageMode === "function" ? Obsidianscout.storageMode() : null;
        if (mode === "localstorage") {
            if (tone === "banner-success") tone = "banner-warning";
            lines.push(`${icon("triangle-exclamation")} Saved entries are in limited browser storage (about 5 MB) because IndexedDB isn't available, which happens in some private windows. Photos may not fit.`);
        } else if (mode === "memory") {
            tone = "banner-danger";
            lines.push(`${icon("circle-xmark")} <strong>This browser can't store entries.</strong> Anything saved offline is lost when the page closes. Leave private browsing mode.`);
        }
        try {
            if (navigator.storage && navigator.storage.persisted && !(await navigator.storage.persisted())) {
                lines.push(`${icon("mobile-screen-button")} The browser may clear this site's data when the device is low on space. Installing the app (Add to Home Screen) protects it.`);
            }
        } catch (e) { /* ignore */ }

        host.innerHTML = `<div class="banner-item ${tone}"><div class="banner-body">${lines.map((l) => `<div class="banner-message">${l}</div>`).join("")}</div></div>`;
        const btn = document.getElementById("btn-recache-missing");
        if (btn) {
            btn.addEventListener("click", async () => {
                Obsidianscout.setButtonLoading(btn, true, "Downloading...");
                const result = await askWorker({ type: "RECACHE_MISSING" }, 120000);
                Obsidianscout.showToast(result && result.fixed ? `Saved ${result.fixed} more files for offline use` : "Couldn't download them. Check the connection and try again.", result && result.fixed ? "success" : "error");
                renderShellStatus();
            });
        }
    }

    // Saved, uploaded or removed in another tab, or moved out of old storage.
    window.addEventListener("obsidianscout:pending-entries-changed", () => {
        updatePendingStats();
        if (activeTab === "pending") loadAndRenderPendingEntries();
    });

    // Initial load: saved entries are read from IndexedDB first.
    if (typeof Obsidianscout.queueReady === "function") {
        try { await Obsidianscout.queueReady(); } catch (e) { /* render what's loaded */ }
    }
    updatePendingStats();
    updateHistoryStats();
    if (isGuest) switchTab("pending");
    else if (activeTab === "pending") loadAndRenderPendingEntries();
    else loadAndRenderHistoryEntries();
    renderShellStatus();
    runServerCheck();
});
