


const CACHE_NAME = 'obsidianscout-shell-v0-7-9-3';


const NAVIGATION_TIMEOUT_MS = 1500;

// Set to true by the server under `gradlew run`, where files are edited without a new version. Cached copies are then
// only for being offline. Otherwise an edit would not reach the browser until the version changes.
const FILES_CHANGE_IN_PLACE = false;

// Application shell assets cached during install
const ASSETS = [
    '/favicon.ico',
    '/manifest.json',
    '/assets/images/obsidian/obsidian-192.png',
    '/assets/images/obsidian/obsidian-512.png',
    '/base.html',
    '/',
    '/reset-password',
    '/dashboard',
    '/assignments',
    '/my-assignments',
    '/my-stats',
    '/scout',
    '/pit-scout',
    '/qual-scout',
    '/guest',
    '/guest/scout',
    '/guest/pit-scout',
    '/guest/qual-scout',
    '/guest/cache-manager',
    '/js/guest.js',
    '/js/guest-links.js',
    '/js/base/guest-mode.js',
    '/js/components/guest-chrome.js',
    '/prescout',
    '/prescout-scout',
    '/prescout-pit',
    '/prescout-qual',
    '/qr-scanner',
    '/pit-data',
    '/analytics',
    '/custom-analytics',
    '/compare',
    '/data-validation',
    '/graphs',
    '/events',
    '/teams',
    '/rankings',
    '/projected-rankings',
    '/qual-rankings',
    '/team',
    '/matches',
    '/predictor',
    '/event-predictor',
    '/alliances',
    '/alliance-edit',
    '/alliance-selection',
    '/pick-list',
    '/playoff-bracket',
    '/match-briefing',
    '/match-data',
    '/match-planning',
    '/match-checklist',
    '/battery-tracker',
    '/match-predictions',
    '/prediction-leaderboard',
    '/error-reports',
    '/load-profiler',
    '/blob-storage',
    '/server-insights',
    '/shared-links',
    '/login',
    '/503',
    '/all-data',
    '/cache-manager',
    '/qual-data',
    '/users',
    '/scouter-report',
    '/config',
    '/controller-settings',
    '/admin-settings',
    '/cluster-management',
    '/feature-flags',
    '/storage-manager',
    '/fcm-settings',
    '/default-configs',
    '/backup',
    '/banners',
    '/chat',
    '/assistant',
    '/agent-review',
    '/automations',
    '/assistant-features',
    '/docs',
    '/contact',
    '/terms',
    '/privacy',
    '/migration',
    '/config-migration',
    '/schema-history',
    '/theme-editor',
    '/tutorials',
    '/404',
    '/500',
    '/css/app.css',
    '/css/base/fonts.css',
    '/css/base/variables.css',
    '/css/base/reset.css',
    '/css/base/typography.css',
    '/css/base/poster.css',
    '/css/layout/shell.css',
    '/css/layout/navigation.css',
    '/css/layout/nav-layouts.css',
    '/css/layout/responsive.css',
    '/css/components/buttons.css',
    '/css/components/cards.css',
    '/css/components/local-ai.css',
    '/css/components/forms.css',
    '/css/components/tables.css',
    '/css/components/modals.css',
    '/css/components/alerts-banners.css',
    '/css/components/widgets.css',
    '/css/pages/dashboard.css',
    '/css/pages/scanner.css',
    '/css/pages/team-profile.css',
    '/css/pages/graphs-analytics.css',
    '/css/pages/tour-wizard.css',
    '/css/pages/public-data.css',
    '/css/pages/agent.css',
    '/css/pages/match-tools.css',
    '/css/utilities/helpers.css',
    '/css/utilities/animations.css',
    '/css/base/design.css',
    '/css/pages/layouts.css',
    '/css/components/gamepad-settings.css',
    '/css/components/match-predictions.css',
    '/css/components/timer-field.css',
    '/css/components/canvas-form.css',
    '/css/components/action-bar.css',
    '/css/share-modal.css',
    '/js/boot-theme.js',
    '/js/common.js',
    '/js/base/storage.js',
    '/js/base/idb-cache.js',
    '/js/base/http.js',
    '/js/base/auth.js',
    '/js/base/access.js',
    '/js/base/i18n.js',
    '/js/base/net-quality.js',
    '/js/base/request-scheduler.js',
    '/js/layout/theme.js',
    '/js/layout/navigation.js',
    '/js/layout/router.js',
    '/js/layout/view-scope.js',
    '/js/layout/view-parts.js',
    '/js/layout/nav-layouts.js',
    '/js/layout/mobile-topbar.js',
    '/js/components/toast.js',
    '/js/components/action-bar.js',
    '/js/components/banners.js',
    '/js/components/connection-widget.js',
    '/js/components/modals.js',
    '/js/components/dialogs.js',
    '/js/components/terms-gate.js',
    '/js/base/age-check.js',
    '/js/components/age-block.js',
    '/js/components/qr-modal.js',
    '/js/components/setup-wizard.js',
    '/js/components/conflict-modal.js',
    '/js/components/edit-entry-modal.js',
    '/js/components/submit-review.js',
    '/js/components/prediction-why.js',
    '/js/components/timer-field.js',
    '/js/components/canvas-form.js',
    '/js/components/match-video.js',
    '/js/base/public-mode.js',
    '/js/base/statbotics.js',
    '/js/utilities/wake-lock.js',
    '/js/components/tour-wizard.js',
    '/js/services/offline-sync.js',
    '/js/services/entry-store.js',
    '/js/services/local-analytics.js',
    '/js/services/device-history.js',
    '/js/services/match-utils.js',
    '/js/services/battery-rotation.js',
    '/js/services/match-prediction-picker.js',
    '/js/services/collab-rooms.js',
    '/js/services/config-collab.js',
    '/js/services/gamepad-service.js',
    '/js/components/error-reporter.js',
    '/js/components/gamepad-settings.js',
    '/js/components/share-modal.js',
    '/js/layout/scroll-reveal.js',
    '/js/services/assignment-advance.js',
    '/js/components/sync-status-banner.js',
    '/js/utilities/fa-icons.js',
    '/js/utilities/sanitizer.js',
    '/js/services/data-compression.js',
    '/js/services/chat-poller.js',
    '/js/services/notification-socket.js',
    '/js/services/live-refresh.js',
    '/js/components/last-updated.js',
    '/js/utilities/quiet-refresh.js',
    '/js/components/slack-banner.js',
    '/js/services/theme-sync.js',
    '/js/services/form-draft.js',
    '/js/services/queue-store.js',
    '/js/services/scouting-save.js',
    '/js/services/form-validation.js',
    '/js/components/save-receipt.js',
    '/js/components/stale-data-notice.js',
    '/js/utilities/helpers.js',
    '/js/utilities/haptics.js',
    '/js/utilities/media.js',
    '/js/utilities/config-duplicates.js',
    '/js/utilities/svg-filters.js',
    '/js/login.js',
    '/js/reset-password.js',
    '/js/dashboard.js',
    '/js/scout.js',
    '/js/pit-scout.js',
    '/js/qual-scout.js',
    '/js/prescout.js',
    '/js/prescout-scout.js',
    '/js/prescout-pit.js',
    '/js/prescout-qual.js',
    '/js/qr-scanner.js',
    '/js/pit-data.js',
    '/js/analytics.js',
    '/js/custom-analytics.js',
    '/js/compare.js',
    '/js/data-validation.js',
    '/js/graphs.js',
    '/js/graph-sources.js',
    '/js/events.js',
    '/js/teams.js',
    '/js/rankings.js',
    '/js/projected-rankings.js',
    '/js/qual-rankings.js',
    '/js/team.js',
    '/js/team-season.js',
    '/js/matches.js',
    '/js/predictor.js',
    '/js/event-predictor.js',
    '/js/alliances.js',
    '/js/alliance-edit.js',
    '/js/alliance-selection.js',
    '/js/pick-list.js',
    '/js/services/playoff-bracket.js',
    '/js/playoff-bracket.js',
    '/js/match-briefing.js',
    '/js/components/calendar-subscribe.js',
    '/js/match-data.js',
    '/js/match-planning.js',
    '/js/match-checklist.js',
    '/js/battery-tracker.js',
    '/js/match-predictions.js',
    '/js/prediction-leaderboard.js',
    '/js/error-reports.js',
    '/js/load-profiler.js',
    '/js/blob-storage.js',
    '/js/server-insights.js',
    '/js/utilities/load-profile.js',
    '/js/shared-links.js',
    '/js/all-data.js',
    '/js/powerbi-export.js',
    '/js/cache-manager.js',
    '/js/qual-data.js',
    '/js/users.js',
    '/js/scouter-report.js',
    '/js/assignments.js',
    '/js/my-assignments.js',
    '/js/settings.js',
    '/js/controller-settings.js',
    '/js/admin-settings.js',
    '/js/event-readiness.js',
    '/js/event-picker.js',
    '/js/cluster-management.js',
    '/js/feature-flags-admin.js',
    '/js/storage-manager.js',
    '/js/backup.js',
    '/js/banners.js',
    '/js/chat.js',
    '/js/assistant.js',
    '/js/agent-review.js',
    '/js/automations.js',
    '/js/assistant-features.js',
    '/js/admin-agent-settings.js',
    '/js/components/proposal-card.js',
    '/js/components/proposal-preview.js',
    '/js/components/ui-control.js',
    '/js/ai/assistant/tools-actions.js',
    '/js/ai/assistant/tools-agent.js',
    '/js/ai/assistant/tools-ui.js',
    '/js/ai/local-ai.js',
    '/js/ai/ai-ui.js',
    '/js/ai/ai-data.js',
    '/js/ai/ai-tools.js',
    '/js/ai/assistant/shared.js',
    '/js/ai/assistant/tools.js',
    '/js/ai/assistant/docs-guide.js',
    '/js/ai/assistant/router.js',
    '/js/ai/assistant/tool-calls.js',
    '/js/ai/assistant/tool-schemas.js',
    '/js/ai/assistant/tool-groups.js',
    '/js/ai/assistant/gemma-format.js',
    '/js/ai/assistant/eval.js',
    '/js/ai/assistant/briefs.js',
    '/js/ai/assistant/verify.js',
    '/js/ai/assistant/display.js',
    '/js/ai/assistant/prompts.js',
    '/js/ai/assistant/tools-extra.js',
    '/js/ai/assistant/tools-data.js',
    '/js/ai/assistant/builder.js',
    '/js/ai/ai-features.js',
    '/js/ai/ai-worker.js',
    '/js/contact.js',
    '/js/migration.js',
    '/js/config-migration.js',
    '/js/schema-history.js',
    '/js/theme-editor.js',
    '/js/tutorials.js',
    '/assets/images/zachary.png',
    // Match planning field drawings (the page also keeps its own copy per year in the obsidianscout-field-images cache)
    '/assets/images/field-images/2025/reefscape.png',
    '/assets/images/field-images/2026/rebuilt.png',
    '/vendor/fonts/material-symbols-outlined.woff2',
    '/vendor/fonts/roboto-latin-wght-normal.woff2',
    '/vendor/fonts/roboto-latin-ext-wght-normal.woff2',
    '/vendor/fonts/roboto-latin-wght-italic.woff2',
    '/vendor/fonts/roboto-latin-ext-wght-italic.woff2',
    '/vendor/fonts/newsreader-latin-opsz-normal.woff2',
    '/vendor/fonts/newsreader-latin-ext-opsz-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-devanagari-300-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-ext-300-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-300-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-devanagari-400-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-ext-400-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-400-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-devanagari-500-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-ext-500-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-500-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-devanagari-600-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-ext-600-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-600-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-devanagari-700-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-ext-700-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-devanagari-latin-700-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-latin-wght-normal.woff2',
    '/vendor/fonts/ibm-plex-sans-latin-ext-wght-normal.woff2',
    '/vendor/fonts/ibm-plex-mono-latin-400-normal.woff2',
    '/vendor/fonts/ibm-plex-mono-latin-ext-400-normal.woff2',
    '/vendor/fonts/ibm-plex-mono-latin-500-normal.woff2',
    '/vendor/fonts/ibm-plex-mono-latin-ext-500-normal.woff2',
    '/vendor/fonts/ibm-plex-mono-latin-600-normal.woff2',
    '/vendor/fonts/ibm-plex-mono-latin-ext-600-normal.woff2',
    '/vendor/fonts/shrikhand-latin-400-normal.woff2',
    '/vendor/fonts/shrikhand-latin-ext-400-normal.woff2',
    '/vendor/fonts/yellowtail-latin-400-normal.woff2',
    '/vendor/qrcode.min.js',
    '/vendor/qr-scanner.min.js',
    '/vendor/qr-scanner-worker.min.js',
    '/vendor/jabcodeJSLib.min.js',
    '/vendor/plotly-2.32.0.min.js',
    '/vendor/marked.min.js',
    '/vendor/purify.min.js',
    '/vendor/html5-qrcode.min.js',
    '/vendor/jsQR.js',
    '/i18n/en.json',
    '/i18n/es.json',
    '/i18n/tr.json',
    '/i18n/he.json',
    // Selected features (#14-#98)
    '/css/components/selected-features.css',
    '/js/my-stats.js',
    '/js/layout/pinned-pages.js',
    '/js/feature-flags-admin.js',
    '/js/components/pick-comments.js',
    '/js/team-photos.js',
    '/js/components/device-warning.js',
    '/js/assignments-device-status.js',
    '/js/components/user-export.js',
    '/js/components/debug-config.js',
    '/js/components/debug-import.js',
    '/js/team-sos.js',
    '/js/match-planning-sos.js',
    '/js/events-compare.js',
    '/js/assignments-double-scout.js',
    '/js/data-validation-disagreements.js',
    '/js/schedule-import.js',
    '/js/season-rollover.js',
    '/js/match-planning-defense.js',
    // UX enhancements (command palette, next match toast, team hover preview)
    '/css/components/ux-enhancements.css',
    '/js/components/command-palette.js',
    '/js/components/next-match-toast.js',
    '/js/components/team-hover-preview.js',
    '/js/services/team-avatars.js',
    '/css/base/frosted.css',
    '/js/components/frosted-select.js',
    '/js/components/select-keys.js',
    '/js/utilities/match-search.js',
];

/** Whether the URL's `?v=` is the app version this worker was served with (CACHE_NAME carries it, dots as dashes). */
function isShellVersion(url) {
    const v = url.searchParams.get('v');
    return !!v && `obsidianscout-shell-v${v.replace(/\./g, '-')}` === CACHE_NAME;
}

function freshAsset(request, url) {
    return fetch(request).then((response) => {
        if (response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
    }).catch(() => cachedPage(request, url)
        .then((cached) => cached || new Response('Offline resource not cached', { status: 503, statusText: 'Offline' })));
}

function cachedPage(request, url) {
    return caches.match(request, { ignoreSearch: true })
        .then((hit) => hit || caches.match(url.pathname, { ignoreSearch: true }));
}

function offlineFallbackPage() {
    return caches.match('/', { ignoreSearch: true })
        .then((root) => root || caches.match('/index.html', { ignoreSearch: true }))
        .then((page) => page || new Response('Offline', { status: 503, statusText: 'Offline' }));
}

/**
 * Network first, but a slow link doesn't hold the page hostage: after NAVIGATION_TIMEOUT_MS the cached copy is shown
 * while the download carries on and refreshes the cache for next time. A page that isn't cached keeps waiting for the
 * network instead of being swapped for the home page, and only an actual network failure falls back further.
 */
function navigationResponse(request, url) {
    const network = fetch(request).then((response) => {
        if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
    });
    const timedOut = new Promise((resolve) => setTimeout(() => resolve(null), NAVIGATION_TIMEOUT_MS));

    return Promise.race([network.catch(() => null), timedOut]).then((first) => {
        if (first) return first;
        return cachedPage(request, url).then((cached) => {
            if (cached) {
                network.catch(() => {});
                return cached;
            }
            return network.catch(() => offlineFallbackPage());
        });
    });
}

function onSlowLink() {
    const link = self.navigator && self.navigator.connection;
    return !!link && (link.saveData || /(^|-)2g$|^3g$/.test(link.effectiveType || ''));
}

/** The page's name when it was sent for smooth navigation, else undefined. */
async function softViewOf(response) {
    if (!(response.headers.get('Content-Type') || '').includes('text/html')) return undefined;
    return (/<body data-soft-view="([a-z0-9-]+)"/.exec(await response.clone().text()) || [])[1];
}

/** In the cache once every page in it is the smooth kind. */
const SMOOTH_MARK = '/__smooth-pages';
let smoothPages = null;

/**
 * The server sends pages for smooth navigation only to browsers that have it on, so pages saved before that are the
 * other kind: offline, every click would load a whole page. This replaces them, once per version.
 */
async function cacheSmoothPages() {
    const cache = await caches.open(CACHE_NAME);
    if (await cache.match(SMOOTH_MARK)) return;
    const pages = ASSETS.filter((url) => url !== '/' && !url.includes('.'));
    const batchSize = onSlowLink() ? 1 : 4;
    let failed = false;
    for (let i = 0; i < pages.length && !failed; i += batchSize) {
        await Promise.all(pages.slice(i, i + batchSize).map(async (url) => {
            try {
                const saved = await cache.match(url);
                const name = saved && await softViewOf(saved);
                if (name && await cache.match(`/views/${name}.js`)) return;
                const response = await fetchShellAsset(url, `${url}?_sw_ver=${encodeURIComponent(CACHE_NAME)}`, [cache]);
                if (response.status !== 200) throw new Error(`Status ${response.status}`);
                await cacheViewScripts(cache, response, [cache]);
                // Also copies saved with a query, which would be found first.
                await cache.delete(url, { ignoreSearch: true });
                await cache.put(url, response);
            } catch (err) {
                // Offline again, most likely. The next page asks for this again and it carries on from here.
                failed = true;
            }
        }));
    }
    if (!failed) await cache.put(SMOOTH_MARK, new Response('1'));
}

/**
 * With smooth navigation a page loads its own scripts from /views/ (routes/PageViews.kt). Such a page is only worth
 * keeping together with them: without, it would open offline and do nothing.
 */
async function cacheViewScripts(cache, response, previous) {
    const name = await softViewOf(response);
    if (!name) return;
    const add = async (path) => {
        const script = await fetchShellAsset(path, `${path}?_sw_ver=${encodeURIComponent(CACHE_NAME)}`, previous);
        if (!script || script.status !== 200) throw new Error(`No script for ${name}`);
        await cache.put(path, script.clone());
        return script;
    };
    const main = await (await add(`/views/${name}.js`)).text();
    const modules = Number((/\{ modules: (\d+)/.exec(main) || [])[1] || 0);
    for (let i = 0; i < modules; i++) await add(`/views/${name}.m${i}.js`);
}

async function previousShellCaches() {
    const keys = await caches.keys();
    return Promise.all(keys.filter((key) => key.startsWith('obsidianscout-shell-') && key !== CACHE_NAME).map((key) => caches.open(key)));
}

/**
 * Downloads a shell file for a new version, unless it is the same as in the previous version's cache: the server then
 * answers 304 and that copy is reused, so a release costs only what changed. Low priority, so the page being looked
 * at gets the bandwidth first.
 */
async function fetchShellAsset(url, fetchUrl, previous) {
    for (const cache of previous) {
        const old = await cache.match(url);
        const etag = old && old.headers.get('ETag');
        if (!etag) continue;
        const response = await fetch(fetchUrl, { cache: 'no-store', priority: 'low', headers: { 'If-None-Match': etag } });
        return response.status === 304 ? old : response;
    }
    return fetch(fetchUrl, { cache: 'reload', priority: 'low' });
}

// Install: Cache all application shell assets in parallel batches for fast installation and full offline readiness
self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(async (cache) => {
                console.log(`[ServiceWorker] Pre-caching offline shell assets for ${CACHE_NAME}`);
                const BATCH_SIZE = onSlowLink() ? 2 : 8;
                const previous = await previousShellCaches();
                for (let i = 0; i < ASSETS.length; i += BATCH_SIZE) {
                    const batch = ASSETS.slice(i, i + BATCH_SIZE);
                    await Promise.all(batch.map(async (url) => {
                        try {
                            // Append version query parameter to bypass Cloudflare edge cache and intermediate CDN caches
                            const fetchUrl = `${url}${url.includes('?') ? '&' : '?'}_sw_ver=${encodeURIComponent(CACHE_NAME)}`;
                            const response = await fetchShellAsset(url, fetchUrl, previous);
                            if (response && response.status === 200) {
                                await cacheViewScripts(cache, response, previous);
                                // Store under clean URL so normal app requests match cache keys directly
                                await cache.put(url, response);
                            }
                        } catch (err) {
                            console.warn(`[ServiceWorker] Failed to fetch shell asset ${url}:`, err);
                        }
                    }));
                }
            })
            .then(() => self.skipWaiting())
    );
});

// Activate: Clean up old caches
self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) => {
            return Promise.all(
                keys.map((key) => {
                    // Only prune our own shell caches. Other caches (e.g. the local AI engines'
                    // multi-GB model caches) must survive version bumps.
                    if (key.startsWith('obsidianscout-shell-') && key !== CACHE_NAME) {
                        console.log('[ServiceWorker] Removing old cache:', key);
                        return caches.delete(key);
                    }
                })
            );
        }).then(() => self.clients.claim())
    );
});

// Fetch: Intercept requests
self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);

    // Skip non-GET requests, cross-origin requests, API calls, and non-http/https requests (like chrome-extension://)
    if (event.request.method !== 'GET' ||
        url.origin !== self.location.origin ||
        url.pathname.startsWith('/api') ||
        (url.protocol !== 'http:' && url.protocol !== 'https:')) {
        return;
    }

    // Local AI model weights and inference engines manage their own Cache Storage;
    // copying them into the shell cache would duplicate gigabytes.
    if (url.pathname.startsWith('/models/') ||
        url.pathname.startsWith('/vendor/transformers/') ||
        url.pathname.startsWith('/vendor/web-llm/')) {
        return;
    }

    // 1. Navigation / HTML pages: Network-First with Timeout & Cache Fallback
    if (event.request.mode === 'navigate' ||
        url.pathname.endsWith('.html') ||
        url.pathname === '/' ||
        !url.pathname.includes('.')) {

        event.respondWith(navigationResponse(event.request, url));
        return;
    }

    if (FILES_CHANGE_IN_PLACE) {
        event.respondWith(freshAsset(event.request, url));
        return;
    }

    // 2. Static assets (JS, CSS, images, vendor libraries): Stale-While-Revalidate (fetch updated versions in background)
    // If request has query parameters (e.g. ?v=... or ?t=... cache-busters), check exact cache match first
    // so new versions fetch fresh from the network immediately instead of serving old stale cache.
    const matchOptions = url.search ? {} : { ignoreSearch: true };
    const versioned = url.searchParams.has('v');
    event.respondWith(
        caches.match(event.request, matchOptions).then((hit) => {
            // The shell is precached under clean URLs; a request for this worker's own version may use that copy.
            if (hit || !isShellVersion(url)) return hit;
            return caches.match(url.pathname);
        }).then((cachedResponse) => {
            // A versioned URL's content never changes, so there is nothing to revalidate.
            if (cachedResponse && versioned) return cachedResponse;

            const fetchPromise = fetch(event.request).then((networkResponse) => {
                if (networkResponse.status === 200) {
                    const responseClone = networkResponse.clone();
                    caches.open(CACHE_NAME).then((cache) => {
                        cache.put(event.request, responseClone);
                    });
                }
                return networkResponse;
            });

            if (cachedResponse) {
                // Fetch in background to update cache for next time, catching errors silently
                fetchPromise.catch((err) => {
                    console.warn(`[ServiceWorker] Background update failed for ${event.request.url}:`, err);
                });
                return cachedResponse;
            }

            return fetchPromise.catch(() => {
                if (url.search) {
                    // Fallback to cached version without query params if offline
                    return caches.match(event.request, { ignoreSearch: true }).then((fallback) => {
                        return fallback || new Response('Offline resource not cached', { status: 503, statusText: 'Offline' });
                    });
                }
                return new Response('Offline resource not cached', { status: 503, statusText: 'Offline' });
            });
        })
    );
});

// Shell files not in the cache. One keys() listing instead of a cache.match per file: each ignoreSearch match scans
// the whole cache, and ~270 of them took over 12 s, past the 8 s the cache manager page waits for an answer.
async function missingShellAssets(cache) {
    const cached = new Set((await cache.keys()).map((req) => new URL(req.url).pathname));
    return ASSETS.filter((url) => !cached.has(new URL(url, self.location.origin).pathname));
}

// Version query: lets pages tell whether this worker is newer than the HTML they were rendered with
self.addEventListener('message', (event) => {
    if (event.data && event.data.type === 'GET_VERSION' && event.ports && event.ports[0]) {
        event.ports[0].postMessage({ cacheName: CACHE_NAME });
    }
    // Sent by every page: whether smooth navigation is on in this browser.
    if (event.data && event.data.type === 'SMOOTH_PAGES') {
        if (event.data.on) {
            smoothPages = smoothPages || cacheSmoothPages().catch(() => {}).finally(() => { smoothPages = null; });
            event.waitUntil(smoothPages);
        } else {
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.delete(SMOOTH_MARK)));
        }
    }
    // Offline readiness: which shell files this version actually has cached (a failed download during install is
    // skipped so install can finish, and would otherwise go unnoticed until that page is opened offline).
    if (event.data && event.data.type === 'GET_SHELL_STATUS' && event.ports && event.ports[0]) {
        const port = event.ports[0];
        event.waitUntil(caches.open(CACHE_NAME).then(async (cache) => {
            const missing = await missingShellAssets(cache);
            port.postMessage({ cacheName: CACHE_NAME, total: ASSETS.length, missing });
        }).catch((err) => port.postMessage({ cacheName: CACHE_NAME, total: ASSETS.length, missing: null, error: String(err) })));
    }
    // Retry the shell files that failed to download during install.
    if (event.data && event.data.type === 'RECACHE_MISSING' && event.ports && event.ports[0]) {
        const port = event.ports[0];
        event.waitUntil(caches.open(CACHE_NAME).then(async (cache) => {
            let fixed = 0;
            for (const url of await missingShellAssets(cache)) {
                try {
                    const fetchUrl = `${url}${url.includes('?') ? '&' : '?'}_sw_ver=${encodeURIComponent(CACHE_NAME)}`;
                    const response = await fetch(fetchUrl, { cache: 'reload' });
                    if (response.status === 200) {
                        await cacheViewScripts(cache, response, []);
                        await cache.put(url, response);
                        fixed++;
                    }
                } catch (err) { /* still offline */ }
            }
            port.postMessage({ fixed });
        }).catch(() => port.postMessage({ fixed: 0 })));
    }
});

// Push event listener: Handle incoming push messages
self.addEventListener('push', (event) => {
    let data = {};
    if (event.data) {
        try {
            data = event.data.json();
        } catch (e) {
            data = { title: 'New Message', body: event.data.text() };
        }
    }

    const title = data.title || 'New Chat Message';
    const options = {
        body: data.body || 'You have received a new message.',
        icon: '/assets/images/obsidian/obsidian-192.png',
        badge: '/assets/images/obsidian/obsidian-192.png',
        tag: data.tag || 'chat-notification',
        data: data.data || { url: '/chat' },
        vibrate: [100, 50, 100],
        actions: [
            { action: 'open', title: 'Open Chat' }
        ]
    };

    event.waitUntil(
        self.registration.showNotification(title, options)
    );
});

// Notification click listener: Open chat or focus tab and route group
self.addEventListener('notificationclick', (event) => {
    event.notification.close();

    // Slack banners link straight to the message in Slack.
    if (event.notification.data && event.notification.data.groupName === 'Slack') {
        const slackUrl = event.notification.data.url || '/';
        if (clients.openWindow) event.waitUntil(clients.openWindow(slackUrl));
        return;
    }

    let urlToOpen = '/chat';
    if (event.notification.data && event.notification.data.url) {
        urlToOpen = event.notification.data.url;
    }

    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
            // Check if there is already a window open with this URL
            for (let i = 0; i < windowClients.length; i++) {
                const client = windowClients[i];
                if (client.url.includes('/chat') && 'focus' in client) {
                    // Send a message to the page to switch group if needed
                    if (event.notification.data && event.notification.data.groupName) {
                        client.postMessage({
                            type: 'SWITCH_GROUP',
                            groupName: event.notification.data.groupName
                        });
                    }
                    return client.focus();
                }
            }
            // If no window is open, open a new one
            if (clients.openWindow) {
                if (event.notification.data && event.notification.data.groupName) {
                    urlToOpen += `?group=${encodeURIComponent(event.notification.data.groupName)}`;
                }
                return clients.openWindow(urlToOpen);
            }
        })
    );
});
