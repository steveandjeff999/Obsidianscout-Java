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

    const container = document.getElementById("controller-settings-container");
    if (container && window.GamepadSettingsUI && typeof window.GamepadSettingsUI.render === "function") {
        await window.GamepadSettingsUI.render(container);
    }

    window.addEventListener("beforeunload", () => {
        if (window.GamepadSettingsUI && typeof window.GamepadSettingsUI.stopHudLoop === "function") {
            window.GamepadSettingsUI.stopHudLoop();
        }
    });
});
