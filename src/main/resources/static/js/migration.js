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

    const isUserSuperAdmin = me.role === "SUPERADMIN";
    if (!isUserSuperAdmin) {
        document.getElementById("superadmin-locked").classList.remove("hidden");
        document.getElementById("migration-panel").classList.add("hidden");
        return;
    }

    const sourceTypeSelect = document.getElementById("source-type");
    const sqliteFields = document.getElementById("sqlite-fields");
    const postgresFields = document.getElementById("postgres-fields");
    const btnStart = document.getElementById("btn-start-migration");

    sourceTypeSelect.addEventListener("change", () => {
        if (sourceTypeSelect.value === "sqlite") {
            sqliteFields.classList.remove("hidden");
            postgresFields.classList.add("hidden");
        } else {
            sqliteFields.classList.add("hidden");
            postgresFields.classList.remove("hidden");
        }
    });

    let pollInterval = null;

    function startStatusPolling() {
        document.getElementById("migration-idle").classList.add("hidden");
        document.getElementById("migration-active").classList.remove("hidden");
        Obsidianscout.setButtonLoading(btnStart, true, "Migrating...");

        if (pollInterval) clearInterval(pollInterval);

        const statusKeys = {
            "Migrating users...": "migration.status.users",
            "Migrating events...": "migration.status.events",
            "Migrating teams...": "migration.status.teams",
            "Migrating matches...": "migration.status.matches",
            "Migrating scouting data...": "migration.status.scouting",
            "Migrating alliances...": "migration.status.alliances",
            "Migration completed successfully!": "migration.status.success"
        };
        const getLocalizedStatus = (msg) => {
            if (!msg) return "";
            const key = statusKeys[msg];
            return key ? Obsidianscout.t(key, msg) : Obsidianscout.localize(msg);
        };

        pollInterval = setInterval(async () => {
            try {
                const status = await Obsidianscout.request("/api/admin/migration/status");

                // Update progress bar & text
                document.getElementById("migration-progress-bar").style.width = status.progress + "%";
                document.getElementById("migration-progress-percentage").textContent = status.progress + "%";
                document.getElementById("migration-status-text").textContent = getLocalizedStatus(status.message);

                // Update stats
                document.getElementById("count-users").textContent = status.usersMigrated;
                document.getElementById("count-events").textContent = status.eventsMigrated;
                document.getElementById("count-teams").textContent = status.teamsMigrated;
                document.getElementById("count-matches").textContent = status.matchesMigrated;
                document.getElementById("count-scouting").textContent = status.scoutingDataMigrated;
                document.getElementById("count-alliances").textContent = status.alliancesMigrated;

                if (!status.running) {
                    clearInterval(pollInterval);
                    Obsidianscout.setButtonLoading(btnStart, false);
                    if (status.success) {
                        await window.Obsidianscout.alertDialog(Obsidianscout.t("migration.status.success", "Migration completed successfully!"));
                    } else {
                        await window.Obsidianscout.alertDialog(Obsidianscout.t("migration.failed", "Migration failed: ") + getLocalizedStatus(status.message));
                    }
                }
            } catch (e) {
                console.error("Polling status failed:", e);
            }
        }, 1000);
    }

    btnStart.addEventListener("click", async () => {
        const type = sourceTypeSelect.value;
        let payload = {
            sourceType: type
        };

        if (type === "sqlite") {
            const path = document.getElementById("sqlite-path").value.trim();
            if (!path) {
                await window.Obsidianscout.alertDialog(Obsidianscout.t("migration.sqlite_path_required", "Please enter the folder path"));
                Obsidianscout.setButtonLoading(btnStart, false);
                return;
            }
            payload.sqliteInstancePath = path;
        } else {
            const host = document.getElementById("pg-host").value.trim();
            const port = parseInt(document.getElementById("pg-port").value.trim()) || 5432;
            const user = document.getElementById("pg-user").value.trim();
            const passwordPlain = document.getElementById("pg-password").value;
            const database = document.getElementById("pg-db-main").value.trim();
            const databaseUsers = document.getElementById("pg-db-users").value.trim();
            const databasePages = document.getElementById("pg-db-pages").value.trim();
            const databaseMisc = document.getElementById("pg-db-misc").value.trim();
            const databaseImages = document.getElementById("pg-db-images").value.trim();
            const databaseStatboticsepa = document.getElementById("pg-db-statboticsepa").value.trim();

            if (!host || !user || !database) {
                await window.Obsidianscout.alertDialog(Obsidianscout.t("migration.pg_fields_required", "Host, Username, and Main Database are required."));
                Obsidianscout.setButtonLoading(btnStart, false);
                return;
            }

            payload.pgConfig = {
                host,
                port,
                user,
                passwordPlain,
                database,
                databaseUsers,
                databasePages,
                databaseMisc,
                databaseImages,
                databaseStatboticsepa
            };
        }

        Obsidianscout.setButtonLoading(btnStart, true, "Starting...");
        try {
            const res = await Obsidianscout.request("/api/admin/migration/run", {
                method: "POST",
                json: payload
            });
            if (res.success) {
                startStatusPolling();
            } else {
                await window.Obsidianscout.alertDialog(Obsidianscout.t("migration.failed_start", "Failed to start migration: ") + (res.error || "Unknown error"));
                Obsidianscout.setButtonLoading(btnStart, false);
            }
        } catch (e) {
            await window.Obsidianscout.alertDialog("Error: " + e.message);
            Obsidianscout.setButtonLoading(btnStart, false);
        }
    });

    /** Waits for the server to go down and answer again. Servers restart in turn, so this one can take a few minutes. */
    async function waitForServerRestart() {
        const isUp = () => fetch("/api/health", { cache: "no-store" }).then(res => res.ok, () => false);
        const giveUpAt = Date.now() + 10 * 60 * 1000;
        let wentDown = false;
        while (Date.now() < giveUpAt) {
            await new Promise(resolve => setTimeout(resolve, 2000));
            const up = await isUp();
            if (up && wentDown) return true;
            if (!up) wentDown = true;
        }
        return false;
    }

    // Reset Database logic
    const btnResetDatabase = document.getElementById("btn-reset-database");
    const resetPasswordConfirm = document.getElementById("reset-password-confirm");

    if (btnResetDatabase && resetPasswordConfirm) {
        btnResetDatabase.addEventListener("click", async () => {
            const password = resetPasswordConfirm.value;
            if (!password) {
                await window.Obsidianscout.alertDialog("Please enter your password to confirm database reset.");
                Obsidianscout.setButtonLoading(btnResetDatabase, false);
                return;
            }

            if (!await window.Obsidianscout.confirmDialog("ARE YOU ABSOLUTELY SURE? This will permanently delete all data in the database!", { danger: true })) {
                return;
            }

            Obsidianscout.setButtonLoading(btnResetDatabase, true, "Resetting...");
            try {
                const res = await Obsidianscout.request("/api/admin/reset-database", {
                    method: "POST",
                    json: { password: password }
                });

                if (res.success) {
                    await window.Obsidianscout.alertDialog(`Database reset completed successfully! ${res.message}`);
                    Obsidianscout.setButtonLoading(btnResetDatabase, true, "Restarting server...");
                    if (await waitForServerRestart()) {
                        window.location.reload();
                    } else {
                        await window.Obsidianscout.alertDialog("The server hasn't come back yet. If it wasn't started with its run script, start it again yourself.");
                    }
                } else {
                    await window.Obsidianscout.alertDialog("Failed to reset database: " + (res.error || "Unknown error"));
                }
            } catch (e) {
                await window.Obsidianscout.alertDialog("Error resetting database: " + e.message);
            } finally {
                Obsidianscout.setButtonLoading(btnResetDatabase, false);
            }
        });
    }

    // Check initial status
    try {
        const initialStatus = await Obsidianscout.request("/api/admin/migration/status");
        const statusKeys = {
            "Migrating users...": "migration.status.users",
            "Migrating events...": "migration.status.events",
            "Migrating teams...": "migration.status.teams",
            "Migrating matches...": "migration.status.matches",
            "Migrating scouting data...": "migration.status.scouting",
            "Migrating alliances...": "migration.status.alliances",
            "Migration completed successfully!": "migration.status.success"
        };
        const getLocalizedStatus = (msg) => {
            if (!msg) return "";
            const key = statusKeys[msg];
            return key ? Obsidianscout.t(key, msg) : Obsidianscout.localize(msg);
        };

        if (initialStatus.running) {
            startStatusPolling();
        } else if (initialStatus.progress > 0) {
            // Show last run stats
            document.getElementById("migration-idle").classList.add("hidden");
            document.getElementById("migration-active").classList.remove("hidden");
            document.getElementById("migration-progress-bar").style.width = initialStatus.progress + "%";
            document.getElementById("migration-progress-percentage").textContent = initialStatus.progress + "%";
            document.getElementById("migration-status-text").textContent = getLocalizedStatus(initialStatus.message);
            document.getElementById("count-users").textContent = initialStatus.usersMigrated;
            document.getElementById("count-events").textContent = initialStatus.eventsMigrated;
            document.getElementById("count-teams").textContent = initialStatus.teamsMigrated;
            document.getElementById("count-matches").textContent = initialStatus.matchesMigrated;
            document.getElementById("count-scouting").textContent = initialStatus.scoutingDataMigrated;
            document.getElementById("count-alliances").textContent = initialStatus.alliancesMigrated;
        }
    } catch (e) {
        console.error("Failed to fetch initial migration status:", e);
    }
});

