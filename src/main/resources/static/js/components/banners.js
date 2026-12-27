/**
 * Component Banners Module - ObsidianScout
 * Fetches, renders, and manages dismissible & expandable system alert banners.
 */

import { isVisitorMode } from '../base/guest-mode.js';
import { request, getCachedData } from '../base/http.js';
import { ensureDOMPurify, sanitizeBannerHtml } from '../utilities/sanitizer.js';
import { onInvalidate } from '../services/notification-socket.js';

let isDelegationInitialized = false;
let _bannersInFlight = null;

function initBannerEventDelegation() {
    if (isDelegationInitialized) return;
    isDelegationInitialized = true;

    document.addEventListener("click", (e) => {
        const toggleBtn = e.target.closest(".btn-banner-toggle");
        if (toggleBtn) {
            const item = toggleBtn.closest(".banner-item");
            if (item) {
                const details = item.querySelector(".banner-details");
                if (details) {
                    const isHidden = details.classList.toggle("hidden");
                    toggleBtn.textContent = isHidden ? "Read More" : "Show Less";
                }
            }
            return;
        }

        const closeBtn = e.target.closest(".btn-banner-close");
        if (closeBtn) {
            const item = closeBtn.closest(".banner-item");
            if (item) {
                const bannerId = item.dataset.id;
                item.remove();
                if (bannerId) {
                    let dismissed = [];
                    try {
                        const saved = localStorage.getItem("obsidianscout:dismissed_banners");
                        if (saved) dismissed = JSON.parse(saved);
                    } catch (err) {
                        console.warn("Failed to load dismissed banners", err);
                    }
                    if (!dismissed.includes(bannerId)) {
                        dismissed.push(bannerId);
                        try {
                            localStorage.setItem("obsidianscout:dismissed_banners", JSON.stringify(dismissed));
                        } catch (err) {
                            console.warn("Failed to save dismissed banners", err);
                        }
                    }
                }
                const container = document.querySelector(".banner-container:not(.sync-status-host)");
                if (container && container.children.length === 0) {
                    container.remove();
                }
            }
            return;
        }
    });
}

function renderBanners(banners, mainContent) {
    let container = document.querySelector(".banner-container:not(.sync-status-host)");
    if (!banners || banners.length === 0) {
        if (container) container.remove();
        return;
    }

    let dismissed = [];
    try {
        const saved = localStorage.getItem("obsidianscout:dismissed_banners");
        if (saved) dismissed = JSON.parse(saved);
    } catch (e) {
        console.warn("Failed to load dismissed banners", e);
    }

    const visibleBanners = banners.filter(banner => !(banner.isDismissible && dismissed.includes(banner.id)));
    if (visibleBanners.length === 0) {
        if (container) container.remove();
        return;
    }

    const currentKey = JSON.stringify(visibleBanners);
    if (container && container.dataset.renderedKey === currentKey) {
        return;
    }

    if (!container) {
        container = document.createElement("div");
        container.className = "banner-container";
        mainContent.insertBefore(container, mainContent.firstChild);
    }
    container.dataset.renderedKey = currentKey;
    container.innerHTML = "";

    visibleBanners.forEach(banner => {

        const item = document.createElement("div");
        const safeType = ['info', 'warning', 'danger', 'error', 'success'].includes(banner.bannerType) ? banner.bannerType : 'info';
        item.className = `banner-item banner-${safeType}`;
        item.dataset.id = banner.id;

        const cleanMessage = sanitizeBannerHtml(banner.message);

        let html = `
            <div class="banner-body">
                <div class="banner-message">${cleanMessage}</div>
        `;

        if (banner.isExpandable && banner.expandableMessage) {
            const cleanDetails = sanitizeBannerHtml(banner.expandableMessage);
            html += `
                <div class="banner-details hidden">${cleanDetails}</div>
                <button class="btn-banner-toggle" type="button">Read More</button>
            `;
        }

        html += `</div>`;

        if (banner.isDismissible) {
            html += `<button class="btn-banner-close" type="button" aria-label="Close banner">&times;</button>`;
        }

        item.innerHTML = html;
        container.appendChild(item);
    });
}

export async function loadAndRenderBanners() {
    // Team banners belong to signed-in users; a public data view shows none.
    if (isVisitorMode()) return;
    if (_bannersInFlight) return _bannersInFlight;

    let mainContent = null;
    _bannersInFlight = (async () => {
        initBannerEventDelegation();
        mainContent = document.querySelector(".main-content") || document.querySelector(".login-shell") || document.querySelector(".shell");
        if (!mainContent) return;

        if (!window._bannerPeriodicTimer) {
            // Banner changes arrive as a push over the notification socket; the poll covers the login page (no socket)
            // and changes made through another cluster node.
            window._bannerPeriodicTimer = setInterval(() => {
                if (!document.hidden) loadAndRenderBanners();
            }, 60000);
            onInvalidate(["banners"], () => loadAndRenderBanners());
            window.addEventListener("obsidianscout:database-full", () => loadAndRenderBanners());
        }

        try {
            await ensureDOMPurify();
            const page = document.body.dataset.page;
            if (page === "reset-password") return;

            const path = (page === "login") ? "/api/banners/login" : "/api/banners";

            // Render cached banners immediately if present (SWR)
            const cachedBanners = getCachedData ? getCachedData(path) : null;
            if (Array.isArray(cachedBanners) && cachedBanners.length > 0) {
                renderBanners(cachedBanners, mainContent);
            }

            let banners = [];
            try {
                banners = await request(path, { background: true });
            } catch (err) {
                if (err.status === 503) {
                    banners = [{
                        id: "sys-db-quorum-lost",
                        teamNumber: 0,
                        message: "Database Quorum Lost: CockroachDB cluster has lost quorum (majority of nodes offline). Database read/write operations are temporarily restricted until quorum is restored.",
                        bannerType: "danger",
                        isDismissible: false,
                        isExpandable: true,
                        expandableMessage: err.message || "CockroachDB requires a majority consensus of nodes to execute database transactions safely. The cluster is currently under-quorum. Full operation will resume automatically when peer nodes reconnect.",
                        isActive: true
                    }];
                } else {
                    console.error("Failed to load banners:", err);
                    return;
                }
            }

            renderBanners(banners, mainContent);
        } catch (error) {
            console.error("Failed to load banners:", error);
        }
    })().finally(() => {
        _bannersInFlight = null;
        // Smooth navigation replaced the page meanwhile, and the banners went with it.
        if (mainContent && !mainContent.isConnected) loadAndRenderBanners();
    });

    return _bannersInFlight;
}
