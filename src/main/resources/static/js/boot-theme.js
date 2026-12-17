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
        var meta = ui && Object.prototype.hasOwnProperty.call(POSTER_PRINTS, ui) ? POSTER_PRINTS[ui] : null;
        if (meta) {
            var targets = [document.documentElement, document.body];
            for (var i = 0; i < targets.length; i++) {
                var el = targets[i];
                if (!el) continue;
                el.classList.remove("theme-dark", "theme-default");
                el.classList.add("ui-poster", "poster-print-" + meta.slug);
                el.setAttribute("data-poster-print", meta.slug);
                el.setAttribute("data-poster-tone", meta.tone);
            }
            return;
        }
        if (saved !== "light" && document.body) {
            document.body.classList.add("theme-dark");
            if (saved === "default") {
                document.body.classList.add("theme-default");
            }
        }
    } catch (e) {
        console.warn("Theme storage access failed:", e);
    }
})();
