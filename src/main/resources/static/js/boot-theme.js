(function () {
    try {
        var POSTER_PRINTS = {
            "poster-sheet": { slug: "sheet", tone: "light" },
            "poster-soda": { slug: "soda", tone: "light" },
            "poster-diner": { slug: "diner", tone: "light" },
            "poster-blueprint": { slug: "blueprint", tone: "light" },
            "poster-jazz": { slug: "jazz", tone: "dark" }
        };
        var raw = localStorage.getItem("obsidian-theme");
        var saved = (raw === "dark" || raw === "light" || raw === "default") ? raw : "default";
        var ui = localStorage.getItem("obsidian-ui-style");
        if (!ui) ui = "frosted";
        var pageColors = localStorage.getItem("obsidianscout:enable_page_colors") !== "0";
        var targets = [document.documentElement, document.body];

        if (!pageColors) {
            for (var p = 0; p < targets.length; p++) {
                if (targets[p]) targets[p].classList.add("no-page-colors");
            }
        }

        var meta = ui && Object.prototype.hasOwnProperty.call(POSTER_PRINTS, ui) ? POSTER_PRINTS[ui] : null;
        if (meta) {
            for (var i = 0; i < targets.length; i++) {
                var el = targets[i];
                if (!el) continue;
                el.classList.remove("theme-dark", "theme-default", "ui-frosted");
                el.classList.add("ui-poster", "poster-print-" + meta.slug);
                el.setAttribute("data-poster-print", meta.slug);
                el.setAttribute("data-poster-tone", meta.tone);
            }
            return;
        }

        if (ui === "frosted") {
            for (var f = 0; f < targets.length; f++) {
                if (!targets[f]) continue;
                targets[f].classList.remove("theme-default");
                targets[f].classList.add("ui-frosted");
            }
        }

        if (saved !== "light") {
            for (var d = 0; d < targets.length; d++) {
                if (!targets[d]) continue;
                targets[d].classList.add("theme-dark");
                if (saved === "default" && ui !== "frosted") {
                    targets[d].classList.add("theme-default");
                }
            }
        }
    } catch (e) {
        console.warn("Theme storage access failed:", e);
    }
})();
