
function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}

let limit = 50;
let offset = 0;
let currentSearch = "";
let currentTeamFilter = "";
let currentRoleFilter = "";
let currentProgramFilter = "";
let currentSortBy = "team";
let currentSortDir = "asc";
let loadUsersController = null;
let currentUsers = [];

// Pages an admin can give a CUSTOM user. Matches CUSTOM_ROLE_GRANTABLE_PAGES on the server; superadmin pages are never offered.
const CUSTOM_GRANTABLE_PAGES = [
    { id: "scout", label: "Scout" },
    { id: "pit-scout", label: "Pit Scout" },
    { id: "qual-scout", label: "Qual Scout" },
    { id: "prescout", label: "Pre-Scout" },
    { id: "qr-scanner", label: "QR Scanner" },
    { id: "scout-history", label: "Scout History" },
    { id: "all-data", label: "All Data" },
    { id: "match-data", label: "Match Data" },
    { id: "qual-data", label: "Qual Data" },
    { id: "pit-data", label: "Pit Data" },
    { id: "analytics", label: "Analytics" },
    { id: "compare", label: "Compare Teams" },
    { id: "custom-analytics", label: "Custom Analytics" },
    { id: "data-validation", label: "Data Validation" },
    { id: "graphs", label: "Graphs" },
    { id: "events", label: "Events" },
    { id: "teams", label: "Teams" },
    { id: "rankings", label: "Rankings" },
    { id: "projected-rankings", label: "Projected Rankings" },
    { id: "qual-rankings", label: "Qual Rankings" },
    { id: "matches", label: "Matches" },
    { id: "predictor", label: "Predictor" },
    { id: "event-predictor", label: "Event Predictor" },
    { id: "alliances", label: "Alliances" },
    { id: "alliance-selection", label: "Alliance Selection" },
    { id: "playoff-bracket", label: "Playoff Bracket" },
    { id: "pick-list", label: "Pick List" },
    { id: "match-briefing", label: "Match Briefing" },
    { id: "match-planning", label: "Match Planning" },
    { id: "event-info", label: "Event Info" },
    { id: "chat", label: "Chat" },
    { id: "backup", label: "Data Sharing" },
    { id: "shared-links", label: "Shared Links" },
    { id: "docs", label: "Docs" },
    { id: "contact", label: "Contact" },
    { id: "assignments", label: "Scouting Assignments (Admin)" },
    { id: "admin-settings", label: "Admin Settings" },
    { id: "users", label: "Users" },
    { id: "scouter-report", label: "Scout Report" },
    { id: "banners", label: "Banners" }
];

/** Team role page lists, loaded once for the "Copy Scout/Analytics pages" buttons. */
let rolePagesPromise = null;
function loadRolePages() {
    if (!rolePagesPromise) {
        rolePagesPromise = Obsidianscout.request("/api/settings")
            .then((res) => {
                const settings = (res && res.settings) || res || {};
                return { SCOUT: settings.scoutPages || [], ANALYTICS: settings.analyticsPages || [], MINE: settings.customPages || null };
            })
            .catch(() => {
                rolePagesPromise = null;
                return { SCOUT: [], ANALYTICS: [], MINE: null };
            });
    }
    return rolePagesPromise;
}

/**
 * Wires a role select to its page picker: the picker shows only while CUSTOM is selected.
 * [grantable] limits which boxes can be changed (a CUSTOM user managing accounts can only hand out their own
 * pages; the server enforces the same); null means every page. Returns helpers to fill and read the boxes.
 */
function setupPagesPicker(roleSelect, field, grantable = null) {
    const list = field.querySelector(".custom-pages-list");
    list.innerHTML = "";
    CUSTOM_GRANTABLE_PAGES.forEach((page) => {
        const canGrant = !grantable || grantable.includes(page.id);
        const label = document.createElement("label");
        label.style.display = "flex";
        label.style.alignItems = "center";
        label.style.gap = "8px";
        label.style.cursor = canGrant ? "pointer" : "not-allowed";
        if (!canGrant) label.style.opacity = "0.6";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.value = page.id;
        input.disabled = !canGrant;
        label.appendChild(input);
        label.appendChild(document.createTextNode(page.label));
        list.appendChild(label);
    });

    const boxes = () => Array.from(list.querySelectorAll('input[type="checkbox"]'));
    const setPages = (pages) => {
        const wanted = new Set(pages || []);
        boxes().forEach((box) => { box.checked = wanted.has(box.value); });
    };
    const getPages = () => boxes().filter((box) => box.checked).map((box) => box.value);
    const syncVisibility = () => field.classList.toggle("hidden", roleSelect.value !== "CUSTOM");

    // Shortcuts only touch the boxes the caller can change; locked ones keep what the user already had.
    const setChangeablePages = (pages) => {
        const wanted = new Set(pages || []);
        boxes().filter((box) => !box.disabled).forEach((box) => { box.checked = wanted.has(box.value); });
    };

    roleSelect.addEventListener("change", syncVisibility);
    field.querySelectorAll("[data-pages-preset]").forEach((btn) => {
        btn.addEventListener("click", async () => {
            const preset = btn.getAttribute("data-pages-preset");
            if (preset === "NONE") {
                setChangeablePages([]);
                return;
            }
            const rolePages = await loadRolePages();
            setChangeablePages(rolePages[preset]);
        });
    });
    syncVisibility();
    return { setPages, getPages, syncVisibility };
}

// Track pending avatar change for the edit modal
let pendingAvatarBase64 = undefined;  // undefined = no change, null = remove, string = new picture

/** Resize an image File to a square JPEG data-URL (max `size` px). */
async function resizeImageToBase64(file, size = 384) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement("canvas");
                canvas.width = size;
                canvas.height = size;
                const ctx = canvas.getContext("2d");
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(0, 0, size, size);
                // Centre-crop to square
                const srcSize = Math.min(img.width, img.height);
                const sx = (img.width - srcSize) / 2;
                const sy = (img.height - srcSize) / 2;
                ctx.drawImage(img, sx, sy, srcSize, srcSize, 0, 0, size, size);
                resolve(canvas.toDataURL("image/jpeg", 0.85));
            };
            img.onerror = reject;
            img.src = e.target.result;
        };
        reader.onerror = reject;
        reader.readAsDataURL(file);
    });
}

document.addEventListener("DOMContentLoaded", async () => {
    Obsidianscout.initTheme();
    const me = await Obsidianscout.requireAuth();
    if (!me) return;

    Obsidianscout.setUserBadge(me);
    Obsidianscout.setActiveNav();
    Obsidianscout.adjustNavForRole(me);
    Obsidianscout.wireLogout();
    Obsidianscout.wireThemeToggle();

    if (!Obsidianscout.canUseAdminPage(me.role, "users")) {
        document.getElementById("admin-locked").classList.remove("hidden");
        document.getElementById("admin-panel").classList.add("hidden");
        return;
    }

    // Show SUPERADMIN option and program fields only for superadmins
    if (Obsidianscout.isSuperAdmin(me.role)) {
        document.querySelector(".superadmin-option").style.display = "";
        document.querySelector(".edit-superadmin-option").style.display = "";
        const filterSuperadminOpt = document.querySelector(".filter-superadmin-option");
        if (filterSuperadminOpt) filterSuperadminOpt.style.display = "";
        const programFilterField = document.getElementById("program-filter-field");
        if (programFilterField) programFilterField.style.display = "";
        const userProgramField = document.getElementById("user-program-field");
        if (userProgramField) userProgramField.style.display = "";
    } else {
        // iOS Safari ignores display:none on <option>, so take the choices out: the server refuses them anyway.
        document.querySelectorAll(".superadmin-option, .edit-superadmin-option").forEach((opt) => opt.remove());
    }

    // Hide/disable team filter field if user is not a superadmin
    if (!Obsidianscout.isSuperAdmin(me.role)) {
        const teamFilterField = document.getElementById("team-filter-field");
        if (teamFilterField) {
            teamFilterField.style.display = "none";
        }
    }

    // Only admins decide who joins the team; custom users who manage accounts don't get codes.
    if (Obsidianscout.isSuperAdmin(me.role) || me.role === "ADMIN") {
        document.getElementById("admin-code-section").hidden = false;
        document.getElementById("admin-code-team-note").hidden = !Obsidianscout.isSuperAdmin(me.role);
        const createCode = document.getElementById("admin-code-create");
        const codeRole = document.getElementById("admin-code-role");
        createCode.addEventListener("click", async () => {
            createCode.disabled = true;
            try {
                const made = await Obsidianscout.request("/api/admin/admin-approval-codes", {
                    method: "POST",
                    json: {
                        teamNumber: parseInt(document.getElementById("user-team").value, 10) || null,
                        program: document.getElementById("user-program").value,
                        role: codeRole.value
                    }
                });
                document.getElementById("admin-code-for").textContent =
                    t("users.admin_code_for", "{role} code for {program} team {team}:")
                        .replace("{role}", codeRole.querySelector(`option[value="${made.role}"]`)?.textContent || made.role).replace("{program}", made.program).replace("{team}", made.teamNumber);
                document.getElementById("admin-code-value").textContent = made.code;
                document.getElementById("admin-code-result").hidden = false;
            } catch (error) {
                Obsidianscout.showToast(error.message || t("users.admin_code_failed", "The code couldn't be created. Try again."), "error");
            } finally {
                createCode.disabled = false;
            }
        });
    }

    if (Obsidianscout.isSuperAdmin(me.role)) {
        document.getElementById("age-code-section").hidden = false;
        const createAgeCode = document.getElementById("age-code-create");
        createAgeCode.addEventListener("click", async () => {
            createAgeCode.disabled = true;
            try {
                const made = await Obsidianscout.request("/api/admin/reactivation-codes", { method: "POST", json: {} });
                document.getElementById("age-code-value").textContent = made.code;
                document.getElementById("age-code-result").hidden = false;
            } catch (error) {
                Obsidianscout.showToast(error.message || t("users.admin_code_failed", "The code couldn't be created. Try again."), "error");
            } finally {
                createAgeCode.disabled = false;
            }
        });
    }

    if (Obsidianscout.isSuperAdmin(me.role)) wireAgeHolds(() => loadUsers(me, openModal));

    // For ADMIN, pre-fill team number and program and lock them
    const teamInput = document.getElementById("user-team");
    const programSelect = document.getElementById("user-program");
    if (!Obsidianscout.isSuperAdmin(me.role)) {
        if (teamInput) {
            teamInput.value = me.teamNumber;
            teamInput.readOnly = true;
        }
        if (programSelect) {
            programSelect.value = me.program || "FRC";
            programSelect.disabled = true;
        }
    } else {
        if (teamInput) {
            teamInput.value = me.teamNumber || "";
            teamInput.readOnly = false;
        }
        if (programSelect) {
            programSelect.value = me.program || "FRC";
            programSelect.disabled = false;
        }
    }

    // A CUSTOM user given the Users page manages scout-level accounts: no admin roles, and only their own pages.
    const isCustomManager = me.role === "CUSTOM";
    let grantablePages = null;
    if (isCustomManager) {
        document.querySelectorAll('#user-role option[value="ADMIN"], #edit-role option[value="ADMIN"]').forEach((opt) => opt.remove());
        grantablePages = (await loadRolePages()).MINE || [];
    }

    const createPagesPicker = setupPagesPicker(document.getElementById("user-role"), document.getElementById("user-pages-field"), grantablePages);
    const editPagesPicker = setupPagesPicker(document.getElementById("edit-role"), document.getElementById("edit-pages-field"), grantablePages);

    // ── Modal wiring ──────────────────────────────────────────────────────────
    const modal = document.getElementById("edit-modal");

    function openModal(user) {
        document.getElementById("edit-user-id").value  = user.id;
        document.getElementById("edit-username").value = user.username;
        document.getElementById("edit-email").value    = user.email || "";
        document.getElementById("edit-password").value = "";
        document.getElementById("edit-role").value     = user.role;
        editPagesPicker.setPages(user.customPages || []);
        editPagesPicker.syncVisibility();

        // Reset pending avatar state
        pendingAvatarBase64 = undefined;

        // Render avatar preview
        const avatarImg = document.getElementById("edit-avatar-img");
        const avatarPlaceholder = document.getElementById("edit-avatar-placeholder");
        if (user.profilePicture) {
            avatarImg.src = user.profilePicture;
            avatarImg.style.display = "block";
            avatarPlaceholder.style.display = "none";
        } else {
            const initials = (user.username || "?").slice(0, 2).toUpperCase();
            let hue = 0;
            for (let i = 0; i < (user.username || "").length; i++) {
                hue = (hue + user.username.charCodeAt(i) * 37) % 360;
            }
            avatarPlaceholder.textContent = initials;
            avatarPlaceholder.style.setProperty("--avatar-hue", hue + "deg");
            avatarPlaceholder.style.display = "flex";
            avatarImg.style.display = "none";
            avatarImg.src = "";
        }

        // Admins cannot change the role of a superadmin
        const roleField = document.getElementById("edit-role-field");
        if (!Obsidianscout.isSuperAdmin(me.role) && user.role === "SUPERADMIN") {
            roleField.style.display = "none";
        } else {
            roleField.style.display = "";
        }

        modal.classList.add("show");
        document.getElementById("edit-username").focus();
    }

    function closeModal() {
        modal.classList.remove("show");
        pendingAvatarBase64 = undefined;
    }

    document.getElementById("edit-cancel").addEventListener("click", closeModal);
    document.getElementById("edit-cancel-btn").addEventListener("click", closeModal);

    // Close on backdrop click
    modal.addEventListener("click", (e) => {
        if (e.target === modal) closeModal();
    });

    // Close on Escape
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && modal.classList.contains("show")) closeModal();
    });

    // Prevent default form submit on Enter and save changes instead
    document.getElementById("edit-form").addEventListener("submit", (e) => {
        e.preventDefault();
        document.getElementById("edit-save-btn").click();
    });

    // ── Avatar upload wiring ──────────────────────────────────────────────
    const avatarInput = document.getElementById("edit-avatar-input");
    const avatarImg = document.getElementById("edit-avatar-img");
    const avatarPlaceholder = document.getElementById("edit-avatar-placeholder");
    const avatarRemoveBtn = document.getElementById("edit-avatar-remove");

    // Also trigger file picker when clicking the img/placeholder
    [avatarImg, avatarPlaceholder].forEach((el) => {
        el.addEventListener("click", () => avatarInput.click());
    });

    avatarInput.addEventListener("change", async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        try {
            const base64 = await resizeImageToBase64(file, 384);
            pendingAvatarBase64 = base64;
            avatarImg.src = base64;
            avatarImg.style.display = "block";
            avatarPlaceholder.style.display = "none";
        } catch (err) {
            Obsidianscout.showToast("Failed to process image", "error");
        }
        // Reset so the same file can be re-selected
        avatarInput.value = "";
    });

    avatarRemoveBtn.addEventListener("click", () => {
        pendingAvatarBase64 = null; // signal removal
        avatarImg.src = "";
        avatarImg.style.display = "none";
        // Show initials placeholder
        const userId = document.getElementById("edit-user-id").value;
        const user = currentUsers.find(u => u.id === userId);
        if (user) {
            const initials = (user.username || "?").slice(0, 2).toUpperCase();
            let hue = 0;
            for (let i = 0; i < (user.username || "").length; i++) {
                hue = (hue + user.username.charCodeAt(i) * 37) % 360;
            }
            avatarPlaceholder.textContent = initials;
            avatarPlaceholder.style.setProperty("--avatar-hue", hue + "deg");
        }
        avatarPlaceholder.style.display = "flex";
    });

    // ── Save button ───────────────────────────────────────────────────────
    const editSaveBtn = document.getElementById("edit-save-btn");
    editSaveBtn.addEventListener("click", async () => {
        const userId   = document.getElementById("edit-user-id").value;
        const username = document.getElementById("edit-username").value.trim();
        const email    = document.getElementById("edit-email").value.trim();
        const password = document.getElementById("edit-password").value;
        const role     = document.getElementById("edit-role").value;

        const payload = {};
        if (username) payload.username = username;
        if (password) payload.password = password;
        if (role)     payload.role     = role;
        if (role === "CUSTOM") payload.customPages = editPagesPicker.getPages();
        payload.email = email;

        // Profile picture: undefined = no change, null = remove, string = new pic
        if (pendingAvatarBase64 === null) {
            payload.clearProfilePicture = true;
        } else if (pendingAvatarBase64) {
            payload.profilePicture = pendingAvatarBase64;
        }

        if (Object.keys(payload).length === 0) {
            Obsidianscout.showToast("Nothing to update", "info");
            Obsidianscout.setButtonLoading(editSaveBtn, false);
            return;
        }

        try {
            await Obsidianscout.request(`/api/admin/users/${userId}`, {
                method: "PUT",
                json: payload,
                button: editSaveBtn
            });
            Obsidianscout.showToast("User updated", "success");
            closeModal();
            await loadUsers(me, openModal);
        } catch (err) {
            Obsidianscout.showToast(err.message || "Update failed", "error");
        } finally {
            Obsidianscout.setButtonLoading(editSaveBtn, false);
        }
    });

    // ── Create user form ──────────────────────────────────────────────────────
    const userForm = document.getElementById("user-form");
    userForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const submitBtn = userForm.querySelector('button[type="submit"]');
        const username   = document.getElementById("user-username").value.trim();
        const email      = document.getElementById("user-email").value.trim();
        const teamNumber = Obsidianscout.isSuperAdmin(me.role)
            ? parseInt(document.getElementById("user-team").value, 10)
            : Number(me.teamNumber);
        const programSelect = document.getElementById("user-program");
        const program    = Obsidianscout.isSuperAdmin(me.role)
            ? (programSelect ? programSelect.value : (me.program || "FRC"))
            : (me.program || "FRC");
        const password   = document.getElementById("user-password").value;
        const role       = document.getElementById("user-role").value;

        try {
            await Obsidianscout.request("/api/admin/users", {
                method: "POST",
                json: { username, email, teamNumber, password, role, program, customPages: role === "CUSTOM" ? createPagesPicker.getPages() : undefined, ageConfirmed: document.getElementById("user-age-confirmed").checked },
                button: submitBtn
            });
            Obsidianscout.showToast("User created", "success");
            event.target.reset();
            createPagesPicker.setPages([]);
            createPagesPicker.syncVisibility();
            if (!Obsidianscout.isSuperAdmin(me.role)) {
                if (teamInput) {
                    teamInput.value = me.teamNumber;
                    teamInput.readOnly = true;
                }
                if (programSelect) {
                    programSelect.value = me.program || "FRC";
                    programSelect.disabled = true;
                }
            } else {
                if (teamInput) teamInput.value = me.teamNumber || "";
                if (programSelect) programSelect.value = me.program || "FRC";
            }
            await loadUsers(me, openModal);
        } catch (error) {
            Obsidianscout.showToast(error.message || "User creation failed", "error");
        }
    });

    const searchUsernameInput = document.getElementById("search-username");
    const searchTeamInput = document.getElementById("search-team");
    const searchRoleSelect = document.getElementById("search-role");
    const searchProgramSelect = document.getElementById("search-program");
    const resetFiltersBtn = document.getElementById("reset-filters");
    const loadMoreBtn = document.getElementById("load-more-btn");

    let debounceTimeout = null;
    function triggerSearch() {
        currentSearch = searchUsernameInput.value.trim();
        currentTeamFilter = searchTeamInput.value.trim();
        currentRoleFilter = searchRoleSelect.value;
        currentProgramFilter = searchProgramSelect ? searchProgramSelect.value : "";
        loadUsers(me, openModal, false);
    }

    searchUsernameInput.addEventListener("input", () => {
        clearTimeout(debounceTimeout);
        debounceTimeout = setTimeout(triggerSearch, 300);
    });

    searchTeamInput.addEventListener("input", () => {
        clearTimeout(debounceTimeout);
        debounceTimeout = setTimeout(triggerSearch, 300);
    });

    searchRoleSelect.addEventListener("change", triggerSearch);
    if (searchProgramSelect) {
        searchProgramSelect.addEventListener("change", triggerSearch);
    }

    resetFiltersBtn.addEventListener("click", () => {
        searchUsernameInput.value = "";
        searchTeamInput.value = "";
        searchRoleSelect.value = "";
        if (searchProgramSelect) searchProgramSelect.value = "";
        triggerSearch();
    });

    loadMoreBtn.addEventListener("click", () => {
        loadUsers(me, openModal, true);
    });

    // Wire edit/delete buttons click using event delegation on tbody
    const tbody = document.querySelector("#user-table tbody");
    if (tbody) {
        tbody.addEventListener("click", async (e) => {
            const editBtn = e.target.closest('[data-action="edit"]');
            if (editBtn) {
                const userId = editBtn.getAttribute("data-id");
                const user = currentUsers.find(u => u.id === userId);
                if (user) {
                    openModal(user);
                }
                return;
            }

            const exportBtn = e.target.closest('[data-action="export"]');
            if (exportBtn && window.UserExport) {
                const user = currentUsers.find(u => u.id === exportBtn.getAttribute("data-id"));
                if (user && await window.Obsidianscout.confirmDialog(t("export.admin_confirm_lazy", "Export all data for {name}? It is made in the background and you get a notification with the download link. This is recorded in the security log.").replace("{name}", user.username))) {
                    window.UserExport.start(`/api/admin/users/${encodeURIComponent(user.id)}/export`, `/api/admin/users/${encodeURIComponent(user.id)}/export/status`, exportBtn, null);
                }
                return;
            }

            const underageBtn = e.target.closest('[data-action="under-13"]');
            if (underageBtn) {
                const user = currentUsers.find(u => u.id === underageBtn.getAttribute("data-id"));
                if (!user) return;
                const sure = await window.Obsidianscout.confirmDialog(t("users.under13_confirm", "Lock {name}'s account because they are under 13? They are signed out right away, and the site admins are told so they can delete it.").replace("{name}", user.username), { danger: true });
                if (!sure) return;
                underageBtn.disabled = true;
                try {
                    await Obsidianscout.request(`/api/admin/users/${encodeURIComponent(user.id)}/under-13`, { method: "POST", json: {} });
                    Obsidianscout.showToast(t("users.under13_done", "Account locked. The site admins have been told."), "success");
                    await Promise.all([loadUsers(me, openModal), Obsidianscout.isSuperAdmin(me.role) ? loadAgeHolds() : null]);
                } catch (error) {
                    Obsidianscout.showToast(error.message || t("users.holds_failed", "That didn't work. Try again."), "error");
                } finally {
                    underageBtn.disabled = false;
                }
                return;
            }

            const unlockBtn = e.target.closest('[data-action="under-13-unlock"]');
            if (unlockBtn) {
                const user = currentUsers.find(u => u.id === unlockBtn.getAttribute("data-id"));
                if (!user) return;
                if (!await window.Obsidianscout.confirmDialog(t("users.holds_release_confirm", "Release {name}? Only do this if you've confirmed they are 13 or older.").replace("{name}", user.username))) return;
                unlockBtn.disabled = true;
                try {
                    await Obsidianscout.request(`/api/admin/users/${encodeURIComponent(user.id)}/under-13`, { method: "DELETE" });
                    Obsidianscout.showToast(t("users.holds_released_done", "Account released"), "success");
                    await Promise.all([loadUsers(me, openModal), Obsidianscout.isSuperAdmin(me.role) ? loadAgeHolds() : null]);
                } catch (error) {
                    Obsidianscout.showToast(error.message || t("users.holds_failed", "That didn't work. Try again."), "error");
                } finally {
                    unlockBtn.disabled = false;
                }
                return;
            }

            const deleteBtn = e.target.closest('[data-action="delete"]');
            if (deleteBtn) {
                const userId = deleteBtn.getAttribute("data-id");
                const user = currentUsers.find(u => u.id === userId);
                if (!user) return;

                const confirmed = await window.Obsidianscout.confirmDialog(`Are you sure you want to delete the user "${user.username}"? Their submitted scouting data will be preserved under 'Deleted User' on their team, and their unfinished assignments will become unassigned.`, { danger: true });
                if (!confirmed) return;

                try {
                    await Obsidianscout.request(`/api/admin/users/${userId}`, {
                        method: "DELETE"
                    });
                    Obsidianscout.showToast("User deleted successfully", "success");
                    if (userId === me.id) {
                        window.location.href = "/";
                    } else {
                        await loadUsers(me, openModal);
                    }
                } catch (error) {
                    Obsidianscout.showToast(error.message || "Failed to delete user", "error");
                }
            }
        });
    }

    // ── Sorting wiring ────────────────────────────────────────────────────────
    function updateHeaderSortIndicators() {
        document.querySelectorAll("#user-table th.sortable").forEach((th) => {
            const col = th.getAttribute("data-sort");
            const indicator = th.querySelector(".sort-indicator .material-symbols-outlined");
            if (col === currentSortBy) {
                th.classList.add("sorted");
                if (indicator) {
                    indicator.textContent = currentSortDir === "asc" ? "arrow_upward" : "arrow_downward";
                }
            } else {
                th.classList.remove("sorted");
                if (indicator) {
                    indicator.textContent = "unfold_more";
                }
            }
        });
    }

    document.querySelectorAll("#user-table th.sortable").forEach((th) => {
        th.addEventListener("click", () => {
            const col = th.getAttribute("data-sort");
            if (currentSortBy === col) {
                currentSortDir = currentSortDir === "asc" ? "desc" : "asc";
            } else {
                currentSortBy = col;
                currentSortDir = (col === "created" || col === "lastLogin") ? "desc" : "asc";
            }
            updateHeaderSortIndicators();
            loadUsers(me, openModal, false);
        });
    });
    updateHeaderSortIndicators();

    await loadUsers(me, openModal);
});

/** Accounts that may belong to someone under 13, and what was done about earlier ones. Superadmins only. */
async function loadAgeHolds() {
    const section = document.getElementById("age-holds-section");
    let holds;
    try {
        holds = await Obsidianscout.request("/api/admin/age-holds", { noCache: true });
    } catch (error) {
        console.warn("[Users] Could not load locked accounts:", error);
        return;
    }
    section.hidden = holds.length === 0;
    const statuses = {
        HELD: t("users.holds_held", "Locked"),
        RELEASED: t("users.holds_released", "Released"),
        DELETED: t("users.holds_deleted", "Deleted")
    };
    document.getElementById("age-holds-rows").replaceChildren(...holds.map((hold) => {
        const row = document.createElement("tr");
        const done = hold.resolvedAt ? ` (${hold.resolvedBy}, ${new Date(hold.resolvedAt).toLocaleDateString()})` : "";
        [
            hold.username || "-",
            `[${hold.program}] ${hold.teamNumber}`,
            hold.source === "ADMIN" ? t("users.holds_by_admin", "A team admin said so")
                : hold.source === "SITE_ADMIN" ? t("users.holds_by_site_admin", "A site admin said so")
                : t("users.holds_by_date", "Birth date entered"),
            new Date(hold.createdAt).toLocaleString(),
            (statuses[hold.status] || hold.status) + done
        ].forEach((text) => {
            const cell = document.createElement("td");
            cell.textContent = text;
            row.append(cell);
        });
        const actions = document.createElement("td");
        if (hold.status === "HELD") {
            [["release", "edit-btn", t("users.holds_release", "Release")], ["delete", "delete-btn", t("users.holds_delete", "Delete for good")]].forEach(([action, className, text]) => {
                const button = document.createElement("button");
                button.type = "button";
                button.className = className;
                button.dataset.holdAction = action;
                button.dataset.id = hold.id;
                button.dataset.name = hold.username || "-";
                button.textContent = text;
                if (action === "delete") button.style.marginInlineStart = "8px";
                actions.append(button);
            });
        }
        row.append(actions);
        return row;
    }));
}

function wireAgeHolds(reloadUsers) {
    document.getElementById("age-holds-rows").addEventListener("click", async (event) => {
        const button = event.target.closest("[data-hold-action]");
        if (!button || button.disabled) return;
        const remove = button.dataset.holdAction === "delete";
        const deleteEntries = document.getElementById("age-holds-entries").checked;
        const question = !remove ? t("users.holds_release_confirm", "Release {name}? Only do this if you've confirmed they are 13 or older.")
            : deleteEntries ? t("users.holds_delete_confirm_all", "Delete {name} and everything they submitted, including scouting entries? This can't be undone.")
            : t("users.holds_delete_confirm", "Delete {name} and their personal data? Their scouting entries stay without a name. Only choose this if their notes and photos contain nothing personal. This can't be undone.");
        if (!await window.Obsidianscout.confirmDialog(question.replace("{name}", button.dataset.name), { danger: remove })) return;
        button.disabled = true;
        try {
            await Obsidianscout.request(`/api/admin/age-holds/${encodeURIComponent(button.dataset.id)}/${button.dataset.holdAction}`, { method: "POST", json: remove ? { deleteEntries } : {} });
            Obsidianscout.showToast(remove ? t("users.holds_deleted_done", "Account and personal data deleted") : t("users.holds_released_done", "Account released"), "success");
            await Promise.all([loadAgeHolds(), reloadUsers()]);
        } catch (error) {
            Obsidianscout.showToast(error.message || t("users.holds_failed", "That didn't work. Try again."), "error");
            button.disabled = false;
        }
    });
    loadAgeHolds();
}

async function loadUsers(me, openModal, append = false) {
    const tbody = document.querySelector("#user-table tbody");
    if (!tbody) return;

    if (!append) {
        tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; padding: 24px;"><div class="spinner" style="margin: 0 auto 12px; width: 32px; height: 32px;"></div><div>Loading users...</div></td></tr>';
        offset = 0;
        currentUsers = [];
    }

    if (loadUsersController) {
        loadUsersController.abort();
    }
    loadUsersController = new AbortController();
    const signal = loadUsersController.signal;

    try {
        const params = new URLSearchParams();
        params.append("limit", limit);
        params.append("offset", offset);
        if (currentSearch) params.append("q", currentSearch);
        if (currentTeamFilter) params.append("teamNumber", currentTeamFilter);
        if (currentRoleFilter) params.append("role", currentRoleFilter);
        if (currentProgramFilter) params.append("program", currentProgramFilter);
        if (currentSortBy) params.append("sortBy", currentSortBy);
        if (currentSortDir) params.append("sortDir", currentSortDir);

        const users = await Obsidianscout.request(`/api/admin/users?${params.toString()}`, {
            signal: signal
        });
        
        if (!append) {
            tbody.innerHTML = "";
        }

        if (users.length === 0 && !append) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--muted); padding: 24px;">No users found.</td></tr>';
            return;
        }

        users.forEach((user) => {
            currentUsers.push(user);
            const roleLabel = user.role === "SUPERADMIN" ? "Site Admin"
                : user.role === "CUSTOM" ? `${t("users.custom_role", "Custom")} (${(user.customPages || []).length} ${t("users.pages_count", "pages")})`
                : user.role.charAt(0) + user.role.slice(1).toLowerCase();

            // Superadmin can edit anyone; admin can edit non-superadmin users on their team;
            // a custom user with the Users page can't touch admin accounts either
            const canEdit = Obsidianscout.isSuperAdmin(me.role)
                || (user.role !== "SUPERADMIN" && Number(user.teamNumber) === Number(me.teamNumber)
                    && !(me.role === "CUSTOM" && user.role === "ADMIN"));

            const esc = Obsidianscout.escapeHtml;
            const emailDisplay = user.email ? esc(user.email) : `<span style="color: var(--muted); font-style: italic;">None</span>`;
            const lastLoginDisplay = user.lastLogin 
                ? new Date(user.lastLogin).toLocaleString() 
                : `<span style="color: var(--muted); font-style: italic;">${t("users.never", "Never")}</span>`;

            const row = document.createElement("tr");
            const teamDisplay = esc(Obsidianscout.isSuperAdmin(me.role) ? `[${user.program}] ${user.teamNumber}` : user.teamNumber);
            // A site admin can still press "Under 13" on a team's lock: that takes it over, so the team can't undo it.
            const canUnlock = user.ageLock === "TEAM" || (user.ageLock && Obsidianscout.isSuperAdmin(me.role));
            const canLock = !user.ageLock || (user.ageLock === "TEAM" && Obsidianscout.isSuperAdmin(me.role));
            const ageButtons = !canEdit || user.role === "SUPERADMIN" || user.id === (me.userId || me.id) ? "" : [
                canLock ? `<button class="delete-btn" data-action="under-13" data-id="${esc(user.id)}" style="margin-left: 8px;">${esc(t("users.under13", "Under 13"))}</button>` : "",
                canUnlock ? `<button class="edit-btn" data-action="under-13-unlock" data-id="${esc(user.id)}" style="margin-left: 8px;">${esc(t("users.holds_release", "Release"))}</button>` : "",
                user.ageLock && !canUnlock ? `<span data-age-locked style="margin-left: 8px; color: var(--muted);">${esc(t("users.holds_held", "Locked"))}</span>` : ""
            ].join("");
            row.innerHTML = `
                <td>${esc(user.username)}</td>
                <td>${emailDisplay}</td>
                <td>${teamDisplay}</td>
                <td>${roleLabel}</td>
                <td>${new Date(user.createdAt).toLocaleDateString()}</td>
                <td>${lastLoginDisplay}</td>
                <td>
                    ${canEdit ? `<button class="edit-btn" data-action="edit" data-id="${esc(user.id)}">Edit</button>` : ""}
                    ${canEdit ? `<button class="delete-btn" data-action="delete" data-id="${esc(user.id)}" style="margin-left: 8px;">Delete</button>` : ""}
                    ${ageButtons}
                    ${canEdit && window.UserExport ? `<button class="edit-btn" data-action="export" data-id="${esc(user.id)}" style="margin-left: 8px;" title="${esc(t("export.admin_title", "Download everything the server holds about this user"))}">${esc(t("export.admin_button", "Export data"))}</button>` : ""}
                </td>
            `;

            tbody.appendChild(row);
        });

        offset += users.length;

        const loadMoreContainer = document.getElementById("load-more-container");
        if (users.length === limit) {
            loadMoreContainer.classList.remove("hidden");
        } else {
            loadMoreContainer.classList.add("hidden");
        }
    } catch (error) {
        if (error.name === "AbortError") {
            // Ignore manual aborts to prevent showing error messages / retries
            return;
        }
        console.error("Failed to load users:", error);
        if (!append) {
            tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 24px;">
                <div class="retry-error-text" style="margin-bottom: 12px;">Failed to load users: ${Obsidianscout.escapeHtml(error.message)}</div>
                <button class="retry-btn" type="button" id="retry-users-btn">Retry</button>
            </td></tr>`;
            const retryBtn = document.getElementById("retry-users-btn");
            if (retryBtn) {
                retryBtn.addEventListener("click", () => loadUsers(me, openModal, append));
            }
        } else {
            Obsidianscout.showToast("Unable to load more users: " + error.message, "error");
        }
    }
}
