/*
 * Team page: the Photos tab (#69, robot photo history) and the Comments tab (#52, pick-list comments).
 * Photos: GET /api/teams/{n}/photos. Comments: js/components/pick-comments.js.
 */
(function () {
    let teamNumber = null;
    let photos = null;
    let viewerIndex = -1;
    let comparing = false;
    const picked = [];

    function t(key, fallback) {
        return (window.Obsidianscout && typeof Obsidianscout.t === "function") ? Obsidianscout.t(key, fallback) : fallback;
    }
    function esc(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }
    /** Only blob links and image data URLs are drawn, the same rule as the rest of the site. */
    function safeSrc(src) {
        return (window.Obsidianscout && Obsidianscout.isImageValue && Obsidianscout.isImageValue(src)) ? src : "";
    }
    function day(iso) {
        try { return new Date(iso).toLocaleDateString(); } catch (e) { return iso; }
    }

    function ready(fn) {
        const start = () => (window.Obsidianscout && Obsidianscout.request ? fn() : setTimeout(start, 100));
        start();
    }

    // ---------------------------------------------------------------- photos

    function photoCaption(p) {
        const bits = [p.fieldLabel, day(p.takenAt)];
        if (p.isPrescout) bits.push(t("photos.prescout", "Prescout"));
        if (p.fromPartner) bits.push(t("photos.partner", "Alliance partner"));
        else if (p.scout) bits.push(p.scout);
        return bits.filter(Boolean).join(" · ");
    }

    function renderPhotos() {
        const body = document.getElementById("photos-body");
        const compareBtn = document.getElementById("photos-compare-btn");
        if (!photos.length) {
            body.innerHTML = `<p class="notice">${esc(t("photos.none", "No photos of this robot yet. Photos added on Pit Scout or Prescout show up here."))}</p>`;
            compareBtn.disabled = true;
            return;
        }
        compareBtn.disabled = photos.length < 2;
        const groups = [];
        photos.forEach((p, i) => {
            const key = p.eventKey || "";
            let g = groups.find((x) => x.key === key);
            if (!g) groups.push(g = { key, name: p.eventName || p.eventKey || t("photos.no_event", "No event"), items: [] });
            g.items.push({ p, i });
        });
        body.innerHTML = groups.map((g) => `
            <section class="photo-group">
                <h3>${esc(g.name)}${g.key && g.name !== g.key ? ` <span class="sf-muted">(${esc(g.key)})</span>` : ""}</h3>
                <div class="photo-grid">
                    ${g.items.map(({ p, i }) => {
                        const src = safeSrc(p.src);
                        if (!src) return "";
                        return `<button type="button" class="photo-tile ${picked.includes(i) ? "picked" : ""}" data-index="${i}" title="${esc(photoCaption(p))}">
                            <img src="${esc(src)}" alt="${esc(photoCaption(p))}" loading="lazy" />
                            <span class="photo-caption">${esc(photoCaption(p))}</span>
                        </button>`;
                    }).join("")}
                </div>
            </section>`).join("");
        body.querySelectorAll(".photo-tile").forEach((tile) => {
            tile.addEventListener("click", () => {
                const index = Number(tile.dataset.index);
                if (comparing) togglePick(index);
                else openViewer(index);
            });
        });
    }

    function togglePick(index) {
        const at = picked.indexOf(index);
        if (at >= 0) picked.splice(at, 1);
        else {
            if (picked.length >= 2) picked.shift();
            picked.push(index);
        }
        renderPhotos();
        renderCompare();
    }

    function renderCompare() {
        const box = document.getElementById("photos-compare");
        if (!comparing || picked.length < 2) {
            box.classList.add("hidden");
            box.innerHTML = "";
            return;
        }
        const pair = picked.map((i) => photos[i]).sort((a, b) => String(a.takenAt).localeCompare(String(b.takenAt)));
        box.classList.remove("hidden");
        box.innerHTML = pair.map((p) => `
            <figure>
                <img src="${esc(safeSrc(p.src))}" alt="${esc(photoCaption(p))}" />
                <figcaption><strong>${esc(p.eventName || p.eventKey || "")}</strong><br>${esc(photoCaption(p))}</figcaption>
            </figure>`).join("");
    }

    function openViewer(index) {
        viewerIndex = index;
        let overlay = document.getElementById("photo-viewer");
        if (!overlay) {
            overlay = document.createElement("div");
            overlay.id = "photo-viewer";
            overlay.className = "photo-viewer";
            overlay.setAttribute("role", "dialog");
            overlay.setAttribute("aria-modal", "true");
            overlay.innerHTML = `
                <button type="button" class="photo-viewer-close btn ghost" aria-label="${esc(t("photos.close", "Close"))}"><span class="material-symbols-outlined">close</span></button>
                <button type="button" class="photo-viewer-prev btn ghost" aria-label="${esc(t("photos.previous", "Previous photo"))}"><span class="material-symbols-outlined">chevron_left</span></button>
                <figure><img alt="" /><figcaption></figcaption></figure>
                <button type="button" class="photo-viewer-next btn ghost" aria-label="${esc(t("photos.next", "Next photo"))}"><span class="material-symbols-outlined">chevron_right</span></button>`;
            document.body.appendChild(overlay);
            overlay.querySelector(".photo-viewer-close").addEventListener("click", closeViewer);
            overlay.querySelector(".photo-viewer-prev").addEventListener("click", () => step(-1));
            overlay.querySelector(".photo-viewer-next").addEventListener("click", () => step(1));
            overlay.addEventListener("click", (e) => { if (e.target === overlay) closeViewer(); });
            document.addEventListener("keydown", (e) => {
                if (viewerIndex < 0) return;
                if (e.key === "Escape") closeViewer();
                else if (e.key === "ArrowLeft") step(-1);
                else if (e.key === "ArrowRight") step(1);
            });
        }
        overlay.classList.add("open");
        showViewerPhoto();
        overlay.querySelector(".photo-viewer-close").focus();
    }

    function showViewerPhoto() {
        const overlay = document.getElementById("photo-viewer");
        const p = photos[viewerIndex];
        if (!overlay || !p) return;
        overlay.querySelector("img").src = safeSrc(p.src);
        overlay.querySelector("img").alt = photoCaption(p);
        overlay.querySelector("figcaption").textContent =
            `${p.eventName || p.eventKey || ""} · ${photoCaption(p)} (${viewerIndex + 1}/${photos.length})`;
    }

    function step(delta) {
        if (!photos.length) return;
        viewerIndex = (viewerIndex + delta + photos.length) % photos.length;
        showViewerPhoto();
    }

    function closeViewer() {
        viewerIndex = -1;
        document.getElementById("photo-viewer")?.classList.remove("open");
    }

    async function loadPhotos() {
        const body = document.getElementById("photos-body");
        body.innerHTML = `<div class="sf-muted">${esc(t("photos.loading", "Loading photos..."))}</div>`;
        try {
            const list = await Obsidianscout.request(`/api/teams/${encodeURIComponent(teamNumber)}/photos`);
            photos = Array.isArray(list) ? list.filter((p) => safeSrc(p.src)) : [];
            renderPhotos();
        } catch (err) {
            photos = null;
            body.innerHTML = `<p class="notice">${esc(err.message || t("photos.load_failed", "Could not load photos"))}</p>`;
        }
    }

    // ---------------------------------------------------------------- comments

    async function loadComments() {
        const el = document.getElementById("comments-thread");
        if (!el || !window.PickComments) return;
        let settings = {};
        try {
            const res = await Obsidianscout.request("/api/settings");
            settings = (res && res.settings) || {};
        } catch (e) { /* offline */ }
        const eventKey = (Obsidianscout.resolveEventKey(settings) || "").toLowerCase();
        const me = await Obsidianscout.requireAuth();
        const role = String((me && me.role) || "").toUpperCase();
        const canWrite = ["ANALYTICS", "ADMIN", "SUPERADMIN", "CUSTOM"].includes(role);
        const allEvents = document.getElementById("comments-all-events").checked;
        if (!eventKey && !allEvents) {
            el.innerHTML = `<p class="notice">${esc(t("comments.no_event", "Set your event in Admin Settings to add comments."))}</p>`;
            return;
        }
        window.PickComments.renderThread(el, { eventKey, teamNumber, canWrite, allEvents });
    }

    document.addEventListener("DOMContentLoaded", () => {
        teamNumber = parseInt(new URLSearchParams(window.location.search).get("teamNumber"), 10);
        if (!teamNumber || isNaN(teamNumber)) return;
        const photosBtn = document.querySelector('.team-tab-btn[data-tab="photos"]');
        const commentsBtn = document.querySelector('.team-tab-btn[data-tab="comments"]');
        const compareBtn = document.getElementById("photos-compare-btn");

        photosBtn?.addEventListener("click", () => ready(() => { if (photos === null) loadPhotos(); }));
        commentsBtn?.addEventListener("click", () => ready(loadComments));
        document.getElementById("comments-all-events")?.addEventListener("change", () => ready(loadComments));
        compareBtn?.addEventListener("click", () => {
            comparing = !compareBtn.classList.toggle("active") ? false : true;
            document.getElementById("photos-compare-hint").classList.toggle("hidden", !comparing);
            if (!comparing) picked.length = 0;
            renderPhotos();
            renderCompare();
        });
        // Live: another strategist added a comment (comments share the alliance-selection topic).
        ready(() => {
            if (typeof Obsidianscout.liveRefresh !== "function") return;
            Obsidianscout.liveRefresh(["alliance-selection"], async () => {
                window.PickComments?.invalidate();
                if (commentsBtn?.classList.contains("active")) await loadComments();
            });
        });
    });
})();
