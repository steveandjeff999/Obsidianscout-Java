/**
 * ==========================================================================
 * ObsidianScout Master JavaScript Entry Point
 * Modularized Architecture
 * ==========================================================================
 */

// Images with data-fallback-src swap to it when they fail to load. This replaces inline error-handler attributes, which
// the Content-Security-Policy refuses. Error events don't bubble, so listen in the capture phase.
document.addEventListener('error', (event) => {
    const img = event.target;
    if (!(img instanceof HTMLImageElement)) return;
    const fallback = img.dataset.fallbackSrc;
    if (!fallback || img.dataset.fallbackApplied) return;
    img.dataset.fallbackApplied = '1';
    img.src = fallback;
}, true);
// This module runs deferred, so an image may already have failed before the listener existed.
document.querySelectorAll('img[data-fallback-src]').forEach((img) => {
    if (img.complete && img.naturalWidth === 0 && !img.dataset.fallbackApplied) {
        img.dataset.fallbackApplied = '1';
        img.src = img.dataset.fallbackSrc;
    }
});

// 1. Base Layer
import {
    safeGetItem,
    safeSetItem,
    safeRemoveItem,
    clearAllCaches,
    saveScrollPositions,
    restoreScrollPositions,
    getHttpCache,
    getHttpCacheSync,
    setHttpCache,
    removeHttpCache,
    clearAllHttpCaches,
    pruneHttpCaches,
    purgeScoutingHttpCache,
    migrateLocalStorageToIdb
} from './base/storage.js';

import {
    request,
    getCachedData,
    getCsrfToken,
    setButtonLoading,
    withButtonLoading,
    safeParse,
    purgeScoutingCache,
    isScoutingDataPath,
    canRoleCacheScouting
} from './base/http.js';
// Namespace imports for the newest exports: right after a deploy the previous service worker can still hand out the
// previous copy of these unversioned modules, and a missing named export would stop every page from loading.
import * as httpModule from './base/http.js';
import { isPublicMode, renderPublicChrome, wirePublicLinks } from './base/public-mode.js';
import { isGuestMode, isVisitorMode } from './base/guest-mode.js';
import { startGuestPage } from './components/guest-chrome.js';
import * as offlineSyncModule from './services/offline-sync.js';

const isNetworkError = httpModule.isNetworkError || ((error) => {
    if (!error || error.status) return false;
    return !navigator.onLine || /failed to fetch|networkerror|timed out/i.test(String(error.message || ""));
});
const primeHttpCache = httpModule.primeHttpCache || ((path, data) => {
    try { setHttpCache(path, JSON.stringify(data), null); } catch (_) {}
});
const clearRecentGets = httpModule.clearRecentGets || (() => {});
const startAutoUpload = offlineSyncModule.startAutoUpload || (() => {});

import {
    ROLE_HIERARCHY,
    checkLoginStatus,
    getMe,
    requireAuth,
    hasRole,
    isAdmin,
    canUseAdminPage,
    isSuperAdmin,
    canAccessAnalytics,
    hasFeature,
    wireLogout,
    resetCachesForUser,
    softNavigationFlag
} from './base/auth.js';
import * as authModule from './base/auth.js';
import { statboticsOn, initStatboticsVisibility } from './base/statbotics.js';
const markLoginStatus = authModule.markLoginStatus || (() => {});

import {
    DEFAULT_LANG,
    currentLang,
    loadLocale,
    t,
    localize,
    setLanguage,
    applyTranslations,
    translateRebuiltPage,
    injectLanguageSelector
} from './base/i18n.js';

// 2. Layout Layer
import {
    initTheme,
    wireThemeToggle,
    applyCustomTheme,
    applyCustomFont,
    toggleThemeMode,
    bindThemeToggleButtons,
    getColorblindSettings,
    setColorblindSettings,
    applyColorblindSettings,
    openColorblindModal
} from './layout/theme.js';
import * as themeModule from './layout/theme.js';

const THEME_MODES = themeModule.THEME_MODES || ["default", "dark", "light"];
const normalizeThemeMode = themeModule.normalizeThemeMode || ((mode) => (mode === "dark" || mode === "light") ? mode : "default");
const getThemeMode = themeModule.getThemeMode || (() => normalizeThemeMode(safeGetItem("obsidian-theme")));
const setThemeMode = themeModule.setThemeMode || ((mode) => {
    const next = normalizeThemeMode(mode);
    safeSetItem("obsidian-theme", next);
    return next;
});
const updateThemeToggleButtons = themeModule.updateThemeToggleButtons || (() => {});
const getUiStyle = themeModule.getUiStyle || (() => "frosted");
const { getThemeDefaults, getThemeOverride, getThemeRadiusOverride } = themeModule;
const setUiStyle = themeModule.setUiStyle || ((style) => style);
const isFrostedUi = themeModule.isFrostedUi || (() => false);
const isPageColorsEnabled = themeModule.isPageColorsEnabled || (() => true);
const setPageColorsEnabled = themeModule.setPageColorsEnabled || ((enabled) => enabled);

import {
    setUserBadge,
    refreshNavAvatar,
    setActiveNav,
    adjustNavForRole,
    isPageAccessible,
    wireSidebarSearch,
    ensureSidebarAndFooter
} from './layout/navigation.js';

import {
    applyNavLayout,
    restoreSidebarLayout,
    setupTopbarDropdowns,
    wireSidebarToggle,
    sidebarCollapseKey
} from './layout/nav-layouts.js';

import {
    injectMobileTopBar
} from './layout/mobile-topbar.js';

import { initPinnedPages } from './layout/pinned-pages.js';

import {
    resetScrollReveal,
    initScrollReveal,
    refreshScrollReveal
} from './layout/scroll-reveal.js';

// 3. Components Layer
import {
    showToast
} from './components/toast.js';

import {
    loadAndRenderBanners
} from './components/banners.js';

import { initActionBars } from './components/action-bar.js';
import { initCommandPalette } from './components/command-palette.js';
import { initNextMatchToast } from './components/next-match-toast.js';
import { initTeamHoverPreview } from './components/team-hover-preview.js';
import { initFrostedSelects } from './components/frosted-select.js';
import { loadEventAvatars, getCachedTeamAvatar, applyAvatarsToContainer } from './services/team-avatars.js';

import {
    injectConnectionWidget,
    updateConnectionStatus,
    renderServerVersion,
    isServerOnline,
    checkServerConnection,
    setServerOnline,
    startConnectionMonitoring
} from './components/connection-widget.js';

import {
    showImageModal,
    openInlineCameraModal
} from './components/modals.js';
// Photo helpers by namespace (see the note on httpModule above).
import * as modalsModule from './components/modals.js';
import { denyAccess } from './base/access.js';
import { confirmDialog, alertDialog, promptDialog, showUndoToast, clearFormWithUndo } from './components/dialogs.js';
const isImageValue = modalsModule.isImageValue || (() => false);
const imageThumbHtml = modalsModule.imageThumbHtml || (() => "");

import {
    showQrModal
} from './components/qr-modal.js';

import {
    showSetupWizardModal
} from './components/setup-wizard.js';

import {
    openConflictResolutionModal
} from './components/conflict-modal.js';

import {
    openEditEntryModal,
    confirmAndDeleteEntry
} from './components/edit-entry-modal.js';

import {
    initTour,
    startTour,
    endTour,
    showTourLevelSelector,
    runActiveTourStep,
    displayTourStepPopup,
    positionPopupNextToElement,
    clearTourDOM,
    syncTourProgressToServer,
    getAccessibleTutorials,
    getTutorialMode,
    setTutorialMode,
    resetAllTutorialProgress,
    speakZachary,
    stopZacharySpeech,
    isZacharyMuted,
    setZacharyMuted
} from './components/tour-wizard.js';

import {
    initErrorReporter
} from './components/error-reporter.js';

// 4. Services Layer
import {
    CACHE_CONFIGS,
    syncOfflineEntries,
    syncOfflineCache,
    getPendingEntries,
    getPendingSummary,
    getFailedEntries,
    retryFailedEntry,
    discardFailedEntry,
    notifyPendingChanged,
    readPendingQueue,
    enqueueOfflineEntries,
    enqueueOfflineEntry,
    removePendingItem,
    clearPendingQueue
} from './services/offline-sync.js';
import { getLowBandwidthMode, setLowBandwidthMode, isLowBandwidth, getLinkStats } from './base/net-quality.js';
import { syncAllKinds, getSyncInfo } from './services/entry-store.js';

import {
    initSyncStatusBanner,
    renderSyncStatusBanner,
    isPendingLocally,
    updateLocalOnlyChip,
    showSaveResult
} from './components/sync-status-banner.js';

import {
    initAssignmentAdvance,
    getNextAssignment,
    markAssignmentLocallyDone,
    isAutoAdvanceEnabled,
    setAutoAdvanceEnabled,
    renderNextAssignmentChip,
    openSelectPicker
} from './services/assignment-advance.js';

import { faIcon } from './utilities/fa-icons.js';

// New files in this release; always fetched fresh, so plain named imports are safe.
import { saveScoutingEntries, saveScoutingEntry, shouldKeepOnDevice } from './services/scouting-save.js';
import { collectValidatedPayload, clearValidation } from './services/form-validation.js';
import { showSaveReceipt, hideSaveReceipt, signInUrl } from './components/save-receipt.js';
import { queueReady, storageMode } from './services/queue-store.js';
import { initStaleDataNotice, resetStaleDataNotice } from './components/stale-data-notice.js';
import { initLastUpdated, resetLastUpdated } from './components/last-updated.js';

import {
    saveDraft,
    loadDraft,
    clearDraft,
    offerDraftRestore,
    startDraftAutosave
} from './services/form-draft.js';
// Newest form-draft exports, by namespace (see the note on httpModule above).
import * as formDraftModule from './services/form-draft.js';

import {
    downloadJson,
    compressData,
    decompressData,
    compressAndChunkData
} from './services/data-compression.js';

import {
    initChatUnreadPolling
} from './services/chat-poller.js';

import {
    initNotificationSocket,
    onInvalidate
} from './services/notification-socket.js';

import { liveRefresh } from './services/live-refresh.js';

import { isQuietRefresh } from './utilities/quiet-refresh.js';

import {
    initThemeSync
} from './services/theme-sync.js';

import {
    recordDeviceHistory,
    getDeviceHistory,
    getDeviceHistoryForAccount,
    purgeExpiredHistory,
    getActiveAccountInfo,
    markEntryAsSynced,
    markEntriesAsSynced,
    markMatchingEntryAsSynced,
    deleteDeviceHistoryEntry,
    clearDeviceHistory,
    exportDeviceHistory,
    importDeviceHistory,
    HISTORY_STORAGE_KEY,
    RETENTION_DAYS
} from './services/device-history.js';

// 5. Utilities Layer
import {
    formatTimestamp,
    getDeviceTimezone,
    formatTimestampWithVenueTooltip,
    localToUtcEpoch,
    resolveEventKey,
    getEventTimezone,
    formatTeam,
    formatScouter,
    showLoadingSpinner,
    showRetryButton,
    getProgram,
    getProgramPrefix,
    escapeHtml,
    createMatchVideoLinks
} from './utilities/helpers.js';

import {
    triggerHaptic,
    initHapticDelegation
} from './utilities/haptics.js';
import { searchMatches, describeMatch } from './utilities/match-search.js';

import {
    keepScreenAwake,
    releaseScreenAwake
} from './utilities/wake-lock.js';

import {
    showSubmitReview,
    buildReviewSections,
    reviewRowForField,
    isReviewBeforeSubmitEnabled,
    confirmOpenSubmitReview,
    phaseTitle as reviewPhaseTitle,
    reviewActionLabel
} from './components/submit-review.js';

import {
    createMatchVideoPlayer,
    loadMatchVideos,
    appendEntryMatchVideo
} from './components/match-video.js';

import {
    processImageUpload,
    isWebpSupported
} from './utilities/media.js';

import {
    injectLiquidGlassSVG
} from './utilities/svg-filters.js';

console.log("[CommonJS] Script initialized and loaded (Modular Architecture).");
// Visitors without an account aren't asked to report errors.
if (!isVisitorMode()) initErrorReporter();
// Before the page's own scripts render, so Statbotics markup is already hidden or shown.
initStatboticsVisibility();
// Before any page script asks for data, so a first answer from the offline cache is noticed too.
initStaleDataNotice();
initLastUpdated();

export function showModal(modalIdOrEl) {
    const el = typeof modalIdOrEl === 'string' ? document.getElementById(modalIdOrEl) : modalIdOrEl;
    if (el) {
        el.classList.add('show');
        el.classList.remove('hidden');
    }
}

export function hideModal(modalIdOrEl) {
    const el = typeof modalIdOrEl === 'string' ? document.getElementById(modalIdOrEl) : modalIdOrEl;
    if (el) {
        el.classList.remove('show');
    }
}

// Export public API to window.Obsidianscout
window.Obsidianscout = {
    translateRebuiltPage,
    searchMatches,
    describeMatch,
    createMatchVideoPlayer,
    loadMatchVideos: (eventKey, matchKey) => loadMatchVideos(request, eventKey, matchKey),
    appendEntryMatchVideo: (container, entry) => appendEntryMatchVideo(request, container, entry),
    onInvalidate,
    liveRefresh,
    isQuietRefresh,
    showModal,
    hideModal,
    initErrorReporter,
    escapeHtml,
    createMatchVideoLinks,
    getProgram,
    getProgramPrefix,
    request,
    primeHttpCache,
    clearRecentGets,
    isNetworkError,
    getCachedData,
    getMe,
    checkLoginStatus,
    markLoginStatus,
    requireAuth,
    isPublicMode,
    isGuestMode,
    showToast,
    triggerHaptic,
    keepScreenAwake,
    releaseScreenAwake,
    showSubmitReview,
    buildReviewSections,
    reviewRowForField,
    isReviewBeforeSubmitEnabled,
    confirmOpenSubmitReview,
    reviewPhaseTitle,
    reviewActionLabel,
    setUserBadge,
    refreshNavAvatar,
    setActiveNav,
    adjustNavForRole,
    isPageAccessible,
    wireSidebarSearch,
    wireLogout,
    resetCachesForUser,
    initTheme,
    wireThemeToggle,
    THEME_MODES,
    normalizeThemeMode,
    getThemeMode,
    setThemeMode,
    getUiStyle,
    setUiStyle,
    toggleThemeMode,
    updateThemeToggleButtons,
    applyCustomTheme,
    getThemeDefaults,
    getThemeOverride,
    getThemeRadiusOverride,
    applyCustomFont,
    getColorblindSettings,
    setColorblindSettings,
    applyColorblindSettings,
    openColorblindModal,
    applyNavLayout,
    formatTimestamp,
    getDeviceTimezone,
    formatTimestampWithVenueTooltip,
    localToUtcEpoch,
    resolveEventKey,
    getEventTimezone,
    hasRole,
    isAdmin,
    canUseAdminPage,
    isSuperAdmin,
    canAccessAnalytics,
    hasFeature,
    statboticsOn,
    ROLE_HIERARCHY,
    updateConnectionStatus,
    isServerOnline,
    checkServerConnection,
    setServerOnline,
    startConnectionMonitoring,
    syncOfflineEntries,
    getPendingEntries,
    getPendingSummary,
    getFailedEntries,
    retryFailedEntry,
    discardFailedEntry,
    notifyPendingChanged,
    readPendingQueue,
    enqueueOfflineEntries,
    enqueueOfflineEntry,
    removePendingItem,
    clearPendingQueue,
    getLowBandwidthMode,
    setLowBandwidthMode,
    isLowBandwidth,
    getLinkStats,
    syncAllKinds,
    getSyncInfo,
    initSyncStatusBanner,
    renderSyncStatusBanner,
    isPendingLocally,
    updateLocalOnlyChip,
    showSaveResult,
    initAssignmentAdvance,
    getNextAssignment,
    markAssignmentLocallyDone,
    isAutoAdvanceEnabled,
    setAutoAdvanceEnabled,
    renderNextAssignmentChip,
    openSelectPicker,
    faIcon,
    showLoadingSpinner,
    showRetryButton,
    openConflictResolutionModal,
    openEditEntryModal,
    confirmAndDeleteEntry,
    t,
    setLanguage,
    localize,
    formatTeam,
    formatScouter,
    safeGetItem,
    safeSetItem,
    safeRemoveItem,
    clearAllCaches,
    getHttpCache,
    getHttpCacheSync,
    setHttpCache,
    removeHttpCache,
    clearAllHttpCaches,
    downloadJson,
    showQrModal,
    compressData,
    decompressData,
    CACHE_CONFIGS,
    saveDraft,
    loadDraft,
    clearDraft,
    offerDraftRestore,
    startDraftAutosave,
    initTour,
    runActiveTourStep,
    displayTourStepPopup,
    startTour,
    endTour,
    showTourLevelSelector,
    getAccessibleTutorials,
    getTutorialMode,
    setTutorialMode,
    resetAllTutorialProgress,
    speakZachary,
    stopZacharySpeech,
    isZacharyMuted,
    setZacharyMuted,
    showSetupWizardModal,
    setButtonLoading,
    withButtonLoading,
    processImageUpload,
    isWebpSupported,
    openInlineCameraModal,
    showImageModal,
    isImageValue,
    imageThumbHtml,
    purgeScoutingCache,
    isScoutingDataPath,
    canRoleCacheScouting,
    loadAndRenderBanners,
    recordDeviceHistory,
    getDeviceHistory,
    getDeviceHistoryForAccount,
    purgeExpiredHistory,
    getActiveAccountInfo,
    markEntryAsSynced,
    markEntriesAsSynced,
    markMatchingEntryAsSynced,
    deleteDeviceHistoryEntry,
    clearDeviceHistory,
    exportDeviceHistory,
    importDeviceHistory,
    HISTORY_STORAGE_KEY,
    RETENTION_DAYS,
    saveScoutingEntries,
    saveScoutingEntry,
    shouldKeepOnDevice,
    collectValidatedPayload,
    clearValidation,
    showSaveReceipt,
    hideSaveReceipt,
    signInUrl,
    queueReady,
    storageMode,
    isSignInNeededForUpload: offlineSyncModule.isSignInNeededForUpload || (() => false),
    collectDraftFields: formDraftModule.collectDraftFields || (() => ({})),
    applyDraftFields: formDraftModule.applyDraftFields || (() => {}),
    resetDraftBaseline: formDraftModule.resetDraftBaseline || (() => {}),
    newClientId: offlineSyncModule.newClientId,
    confirmDialog,
    alertDialog,
    promptDialog,
    showUndoToast,
    clearFormWithUndo,
    denyAccess
};

// Re-export for ES module consumers
export {
    escapeHtml,
    createMatchVideoLinks,
    getProgram,
    getProgramPrefix,
    request,
    primeHttpCache,
    clearRecentGets,
    isNetworkError,
    getCachedData,
    getMe,
    checkLoginStatus,
    markLoginStatus,
    requireAuth,
    isPublicMode,
    isGuestMode,
    showToast,
    triggerHaptic,
    keepScreenAwake,
    releaseScreenAwake,
    showSubmitReview,
    buildReviewSections,
    reviewRowForField,
    isReviewBeforeSubmitEnabled,
    confirmOpenSubmitReview,
    reviewPhaseTitle,
    reviewActionLabel,
    setUserBadge,
    refreshNavAvatar,
    setActiveNav,
    adjustNavForRole,
    isPageAccessible,
    wireLogout,
    resetCachesForUser,
    initTheme,
    wireThemeToggle,
    THEME_MODES,
    normalizeThemeMode,
    getThemeMode,
    setThemeMode,
    getUiStyle,
    setUiStyle,
    toggleThemeMode,
    updateThemeToggleButtons,
    applyCustomTheme,
    getThemeDefaults,
    getThemeOverride,
    getThemeRadiusOverride,
    applyCustomFont,
    getColorblindSettings,
    setColorblindSettings,
    applyColorblindSettings,
    openColorblindModal,
    applyNavLayout,
    formatTimestamp,
    getDeviceTimezone,
    formatTimestampWithVenueTooltip,
    localToUtcEpoch,
    resolveEventKey,
    hasRole,
    isAdmin,
    canUseAdminPage,
    isSuperAdmin,
    canAccessAnalytics,
    hasFeature,
    statboticsOn,
    ROLE_HIERARCHY,
    updateConnectionStatus,
    isServerOnline,
    checkServerConnection,
    setServerOnline,
    startConnectionMonitoring,
    syncOfflineEntries,
    showLoadingSpinner,
    showRetryButton,
    openConflictResolutionModal,
    openEditEntryModal,
    confirmAndDeleteEntry,
    t,
    setLanguage,
    localize,
    formatTeam,
    formatScouter,
    safeGetItem,
    safeSetItem,
    safeRemoveItem,
    clearAllCaches,
    getHttpCache,
    getHttpCacheSync,
    setHttpCache,
    removeHttpCache,
    clearAllHttpCaches,
    downloadJson,
    showQrModal,
    compressData,
    decompressData,
    CACHE_CONFIGS,
    initTour,
    runActiveTourStep,
    displayTourStepPopup,
    startTour,
    endTour,
    showTourLevelSelector,
    getAccessibleTutorials,
    getTutorialMode,
    setTutorialMode,
    resetAllTutorialProgress,
    speakZachary,
    stopZacharySpeech,
    isZacharyMuted,
    setZacharyMuted,
    showSetupWizardModal,
    setButtonLoading,
    withButtonLoading,
    processImageUpload,
    isWebpSupported,
    openInlineCameraModal,
    showImageModal,
    isImageValue,
    imageThumbHtml,
    purgeScoutingCache,
    isScoutingDataPath,
    canRoleCacheScouting,
    loadAndRenderBanners,
    recordDeviceHistory,
    getDeviceHistory,
    getDeviceHistoryForAccount,
    purgeExpiredHistory,
    getActiveAccountInfo,
    markEntryAsSynced,
    markEntriesAsSynced,
    markMatchingEntryAsSynced,
    deleteDeviceHistoryEntry,
    clearDeviceHistory,
    exportDeviceHistory,
    importDeviceHistory,
    HISTORY_STORAGE_KEY,
    RETENTION_DAYS
};

// ==========================================================================
// Lifecycle & Service Worker Initialization
// ==========================================================================

function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding)
        .replace(/\-/g, '+')
        .replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

const PUSH_SUB_META_KEY = "obsidianscout:push_sub_meta";
const PUSH_SUB_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function scheduleIdle(fn, timeoutMs = 1500) {
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(() => {
            try { fn(); } catch (e) { console.warn("[Idle] Task failed:", e); }
        }, { timeout: timeoutMs });
    } else {
        setTimeout(() => {
            try { fn(); } catch (e) { console.warn("[Idle] Task failed:", e); }
        }, 800);
    }
}

/** Resolves once the page and its first requests are done, or after 10 s at most past the load event. */
function afterPageLoad() {
    return new Promise((resolve) => {
        const whenIdle = () => scheduleIdle(resolve, 10000);
        if (document.readyState === 'complete') whenIdle();
        else window.addEventListener('load', whenIdle, { once: true });
    });
}

async function initPushNotifications(registration) {
    if (!('PushManager' in window)) {
        console.warn('[Push] Push messaging is not supported in this browser');
        return;
    }
    try {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            console.warn('[Push] Permission for notifications was denied');
            return;
        }

        const currentVersion = getPageAssetVersion() || "";
        let subscription = await registration.pushManager.getSubscription();
        if (subscription) {
            try {
                const metaRaw = safeGetItem(PUSH_SUB_META_KEY);
                const meta = metaRaw ? JSON.parse(metaRaw) : null;
                if (meta &&
                    meta.endpoint === subscription.endpoint &&
                    meta.version === currentVersion &&
                    meta.updatedAt &&
                    (Date.now() - meta.updatedAt) < PUSH_SUB_MAX_AGE_MS) {
                    return;
                }
            } catch (_) {}
        }

        const response = await request("/api/push/public-key");
        if (!response || !response.publicKey) {
            console.warn('[Push] Failed to load VAPID public key from server');
            return;
        }
        const serverKey = urlBase64ToUint8Array(response.publicKey);

        if (subscription) {
            let keyMismatch = false;
            if (subscription.options && subscription.options.applicationServerKey) {
                const subKey = new Uint8Array(subscription.options.applicationServerKey);
                if (serverKey.length !== subKey.length || !serverKey.every((v, i) => v === subKey[i])) {
                    keyMismatch = true;
                }
            } else {
                keyMismatch = true;
            }

            if (keyMismatch) {
                console.log('[Push] VAPID public key changed or mismatch detected, unsubscribing...');
                await subscription.unsubscribe();
                subscription = null;
            }
        }

        if (!subscription) {
            subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: serverKey
            });
        }

        await request("/api/push/subscribe", {
            method: "POST",
            json: subscription
        });
        safeSetItem(PUSH_SUB_META_KEY, JSON.stringify({
            endpoint: subscription.endpoint,
            version: currentVersion,
            updatedAt: Date.now()
        }));
        console.log('[Push] Subscribed successfully and registered on backend');
    } catch (e) {
        console.warn('[Push] Failed to register push subscription:', e);
    }
}

function initGlobalSidebarAndUser(sidebarEl) {
    if (!sidebarEl) return;

    initTheme();
    wireThemeToggle();
    wireLogout();
    setActiveNav();

    try {
        const meText = safeGetItem("cache:/api/auth/me");
        if (meText) {
            const parsed = JSON.parse(meText);
            const user = parsed.user || parsed;
            if (user && user.username) {
                setUserBadge(user);
                adjustNavForRole(user);
            }
        }
    } catch (e) {
        console.warn("[Sidebar] Failed to load cached user info:", e);
    }

    refreshSignedInUser();
}

let signedInAs = null;

function refreshSignedInUser(options) {
    return getMe(options).then((user) => {
        if (user && user.username) {
            // Another tab signed in as someone else: nothing of the previous account may stay in this document.
            if (signedInAs && user.userId && signedInAs !== user.userId) {
                window.location.reload();
                return;
            }
            signedInAs = user.userId || signedInAs;
            setUserBadge(user);
            adjustNavForRole(user);
            chooseNavigationMode();
        }
    }).catch((err) => {
        console.warn("[Sidebar] getMe background update failed:", err);
    });
}

/** Tells the server which kind of page to send from the next full load on (routes/PageViews.kt). */
function chooseNavigationMode() {
    const flag = softNavigationFlag();
    if (flag === null) return;
    let failed = false;
    try { failed = !!sessionStorage.getItem("obsidianscout:soft_nav_failed"); } catch (e) { /* no storage */ }
    const on = flag && !failed;
    if (on !== /(?:^|; )os_soft_nav=1/.test(document.cookie)) {
        document.cookie = `os_soft_nav=${on ? "1" : ""}; path=/; max-age=${on ? 31536000 : 0}; SameSite=Lax`;
    }
    // The pages saved for offline have to be of the same kind.
    const worker = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (worker) worker.postMessage({ type: "SMOOTH_PAGES", on });
}

/** Smooth navigation (js/layout/router.js) put another page in this document: everything here that depends on the page. */
function onPageChange() {
    applyTranslations();
    setActiveNav();
    resetScrollReveal();
    resetLastUpdated();
    resetStaleDataNotice();
    loadAndRenderBanners();
    initSyncStatusBanner();
    initNotificationSocket();
    // The page itself uses the account from the page before; this asks the server without holding it up.
    refreshSignedInUser({ forceRefresh: true, background: true });
}
window.addEventListener("obsidianscout:pagechange", onPageChange);

// Asset version the server stamped on this page's script tags (e.g. /js/common.js?v=0.6.5.9)
function getPageAssetVersion() {
    const script = document.querySelector('script[src*="/js/common.js"]');
    if (!script) return null;
    try {
        return new URL(script.src, location.href).searchParams.get('v');
    } catch (e) {
        return null;
    }
}

// Resolves true only when the given worker's CACHE_NAME differs from this page's asset version
function isPageOlderThanWorker(worker) {
    const pageVersion = getPageAssetVersion();
    if (!pageVersion) return Promise.resolve(false);
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        const timeout = setTimeout(() => resolve(false), 3000);
        channel.port1.onmessage = (event) => {
            clearTimeout(timeout);
            const cacheName = event.data && event.data.cacheName;
            resolve(!!cacheName && cacheName !== `obsidianscout-shell-v${pageVersion.replace(/\./g, '-')}`);
        };
        try {
            worker.postMessage({ type: 'GET_VERSION' }, [channel.port2]);
        } catch (e) {
            clearTimeout(timeout);
            resolve(false);
        }
    });
}

// Map Font Awesome icon class names to Google Material Symbols ligatures
const FA_TO_MATERIAL = {
    "fa-copy": "content_copy",
    "fa-download": "download",
    "fa-bell": "notifications",
    "fa-bolt": "bolt",
    "fa-shield-halved": "shield",
    "fa-camera": "photo_camera",
    "fa-rotate": "refresh",
    "fa-arrows-rotate": "sync",
    "fa-sync-alt": "sync",
    "fa-rotate-right": "redo",
    "fa-rotate-left": "undo",
    "fa-triangle-exclamation": "warning",
    "fa-exclamation-triangle": "warning",
    "fa-exclamation-circle": "error",
    "fa-pen": "edit",
    "fa-pen-nib": "edit",
    "fa-eraser": "ink_eraser",
    "fa-trash": "delete",
    "fa-trash-can": "delete",
    "fa-cloud": "cloud_done",
    "fa-cloud-arrow-up": "cloud_upload",
    "fa-gamepad": "sports_esports",
    "fa-spinner": "progress_activity",
    "fa-lock": "lock",
    "fa-unlock": "lock_open",
    "fa-share-alt": "share",
    "fa-link": "link",
    "fa-bars": "menu",
    "fa-globe": "public",
    "fa-chart-bar": "bar_chart",
    "fa-chart-column": "bar_chart",
    "fa-chart-pie": "pie_chart",
    "fa-chart-line": "show_chart",
    "fa-fire": "local_fire_department",
    "fa-circle-info": "info",
    "fa-envelope-open-text": "mail",
    "fa-handshake": "handshake",
    "fa-folder-open": "folder_open",
    "fa-qrcode": "qr_code_2",
    "fa-magnifying-glass": "search",
    "fa-search": "search",
    "fa-expand": "fullscreen",
    "fa-compress": "fullscreen_exit",
    "fa-moon": "dark_mode",
    "fa-sun": "light_mode",
    "fa-users": "group",
    "fa-users-gear": "manage_accounts",
    "fa-user": "person",
    "fa-calendar-alt": "calendar_today",
    "fa-calendar-days": "calendar_today",
    "fa-clock": "schedule",
    "fa-arrow-left": "arrow_back",
    "fa-arrow-up": "arrow_upward",
    "fa-arrow-down": "arrow_downward",
    "fa-sort": "unfold_more",
    "fa-mobile-screen": "smartphone",
    "fa-laptop": "laptop",
    "fa-key": "key",
    "fa-broom": "cleaning_services",
    "fa-tv": "tv",
    "fa-thumbtack": "push_pin",
    "fa-scroll": "history_edu",
    "fa-fingerprint": "fingerprint",
    "fa-inbox": "inbox",
    "fa-brain": "psychology",
    "fa-table": "table_chart",
    "fa-file-import": "file_open",
    "fa-xmark": "close",
    "fa-circle-check": "check_circle",
    "fa-circle-xmark": "cancel",
    "fa-forward-step": "skip_next",
    "fa-chevron-down": "expand_more",
    "fa-up-right-and-down-left-from-center": "open_in_full",
    "fa-arrow-up-right-from-square": "open_in_new",
    "fa-chart-area": "area_chart",
    "fa-chess": "strategy",
    "fa-circle-notch": "progress_activity",
    "fa-circle-stop": "stop_circle",
    "fa-clipboard-check": "assignment_turned_in",
    "fa-code-compare": "compare_arrows",
    "fa-database": "database",
    "fa-file-lines": "description",
    "fa-floppy-disk": "save",
    "fa-gauge-high": "speed",
    "fa-gears": "settings",
    "fa-id-card": "badge",
    "fa-people-group": "groups",
    "fa-robot": "smart_toy",
    "fa-square-poll-vertical": "poll",
    "fa-star-half-stroke": "star_half",
    "fa-table-list": "table_rows",
    "fa-toolbox": "home_repair_service",
    "fa-trophy": "emoji_events",
    "fa-volume-high": "volume_up",
    "fa-wand-magic-sparkles": "auto_fix_high"
};

function upgradeElementToMaterial(el) {
    if (!el || el.nodeType !== 1) return;
    // Keep Font Awesome for brands (Apple, Slack, etc.)
    if (el.classList.contains("fa-brands") || el.classList.contains("fab")) return;

    for (const cls of Array.from(el.classList)) {
        if (FA_TO_MATERIAL[cls]) {
            const materialName = FA_TO_MATERIAL[cls];
            const isSpinning = el.classList.contains("fa-spin");
            const extraClasses = Array.from(el.classList)
                .filter(c => !c.startsWith("fa-") && c !== "fa" && c !== "fas" && c !== "far" && c !== "fa-solid" && c !== "fa-regular")
                .join(" ");

            el.className = `material-symbols-outlined${isSpinning ? " fa-spin" : ""}${extraClasses ? " " + extraClasses : ""}`;
            el.textContent = materialName;
            el.setAttribute("aria-hidden", "true");
            break;
        }
    }
}

export function initMaterialIcons(root = document) {
    try {
        const icons = root.querySelectorAll ? root.querySelectorAll("i[class*='fa-'], span[class*='fa-']") : [];
        icons.forEach(upgradeElementToMaterial);

        if (!window._obsidianMaterialObserver && typeof MutationObserver !== "undefined" && document.body) {
            window._obsidianMaterialObserver = new MutationObserver((mutations) => {
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes) {
                        if (node.nodeType === 1) {
                            if (node.matches && node.matches("i[class*='fa-'], span[class*='fa-']")) {
                                upgradeElementToMaterial(node);
                            }
                            if (node.querySelectorAll) {
                                node.querySelectorAll("i[class*='fa-'], span[class*='fa-']").forEach(upgradeElementToMaterial);
                            }
                        }
                    }
                }
            });
            window._obsidianMaterialObserver.observe(document.body, { childList: true, subtree: true });
        }
    } catch (e) {
        console.warn("[Icons] Material icons upgrade error:", e);
    }
}

async function onDOMContentLoaded() {
    initMaterialIcons();
    try {
        initActionBars();
    } catch (e) {
        console.warn("[ActionBar] init failed:", e);
    }
    // Migrate legacy HTTP caches from localStorage to IndexedDB to free 5MB quota
    try {
        migrateLocalStorageToIdb();
    } catch (e) {
        console.warn("[Storage] IDB migration check failed:", e);
    }

    // Clean up legacy i18n caches in localStorage
    try {
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith("i18n:")) {
                keysToRemove.push(key);
            }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
    } catch (e) {
        // ignore
    }

    // Visitors to a public data view aren't part of the team: no offline shell, no push prompt. Guests do need the
    // offline shell, to scout without a connection.
    if ('serviceWorker' in navigator && !isPublicMode()) {
        navigator.serviceWorker.addEventListener('controllerchange', () => {
            console.log('[ServiceWorker] Active controller updated to new version. Updates will apply on next navigation or refresh.');
        });

        // Installing downloads the whole offline shell (several MB): wait until this page has finished loading.
        afterPageLoad().then(() => navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }))
            .then(reg => {
                console.log('[ServiceWorker] Registered with scope:', reg.scope);
                // Force an update check on page load
                reg.update().catch(err => console.warn('[ServiceWorker] Update check failed:', err));

                reg.addEventListener('updatefound', () => {
                    const newWorker = reg.installing;
                    if (newWorker) {
                        newWorker.addEventListener('statechange', () => {
                            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                                console.log('[ServiceWorker] New version installed and ready.');
                                // Pages are fetched network-first, so the page on screen is usually already the
                                // version the new worker ships. Only prompt when this page is actually older.
                                isPageOlderThanWorker(newWorker).then((older) => {
                                    if (older && typeof showToast === 'function') {
                                        showToast(t("app.update_available", "New version installed. Refresh to apply latest changes."), "info");
                                    }
                                });
                            }
                        });
                    }
                });

                // Periodically check for updates every hour
                setInterval(() => {
                    reg.update().catch(err => console.warn('[ServiceWorker] Periodic update check failed:', err));
                }, 3600000);

                if (!isGuestMode()) navigator.serviceWorker.ready.then(readyReg => {
                    scheduleIdle(() => initPushNotifications(readyReg));
                });
            })
            .catch(err => console.error('[ServiceWorker] Registration failed:', err));
    }

    initTheme();
    applyNavLayout();
    wireThemeToggle();
    initScrollReveal();

    // Public data view: own sidebar, no sign-in, nothing to sync, poll or upload.
    if (isPublicMode()) {
        await renderPublicChrome(document.querySelector(".sidebar"));
        wirePublicLinks();
        wireSidebarToggle();
        injectMobileTopBar();
        loadLocale(safeGetItem('obsidianscout:lang') || 'en').then(() => applyTranslations());
        return;
    }

    // Guest link: the link's own pages and queue. No account, polling, sockets or messages.
    if (isGuestMode()) {
        await loadLocale(safeGetItem('obsidianscout:lang') || 'en');
        if (!(await startGuestPage(document.querySelector(".sidebar")))) return;
        wireSidebarToggle();
        injectMobileTopBar();
        applyTranslations();
        startConnectionMonitoring();
        startAutoUpload();
        window.addEventListener("offline", () => setServerOnline(false));
        // On the page that lists the waiting entries, they go up when the guest says so.
        const sync = (online) => { if (online && document.body.dataset.page !== "cache-manager") syncOfflineEntries(); };
        window.addEventListener("online", () => checkServerConnection({ force: true }).then(sync));
        checkServerConnection().then(sync);
        return;
    }

    const sidebar = document.querySelector(".sidebar");
    if (sidebar) {
        await ensureSidebarAndFooter(sidebar);
        bindThemeToggleButtons(sidebar);
        updateThemeToggleButtons();
        initPinnedPages(sidebar);
        injectConnectionWidget(sidebar);
        injectLanguageSelector(sidebar);
        renderServerVersion(sidebar);
        initGlobalSidebarAndUser(sidebar);
    }

    wireSidebarToggle();
    injectMobileTopBar();
    startConnectionMonitoring();
    initSyncStatusBanner();
    startAutoUpload();

    window.addEventListener("online", async () => {
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.ready.then(reg => {
                reg.update().catch(err => console.warn('[ServiceWorker] Online update check failed:', err));
            });
        }
        const online = await checkServerConnection({ force: true });
        if (online) {
            const isCacheManager = document.body && document.body.dataset.page === "cache-manager";
            if (!isCacheManager) {
                syncOfflineEntries();
            }
            syncOfflineCache();
            // Caches refresh in the background; fresh data shows on the next page load (no forced reload).
        }
    });
    window.addEventListener("offline", () => {
        setServerOnline(false);
    });

    checkServerConnection().then((online) => {
        if (online) {
            const isCacheManager = document.body && document.body.dataset.page === "cache-manager";
            if (!isCacheManager) {
                syncOfflineEntries();
            }
            // Defer background sync so user's active page navigation gets full uncontended bandwidth
            setTimeout(() => {
                syncOfflineCache();
            }, 10000);
        }
    });

    // Load selected language bundle and apply translations
    loadLocale(safeGetItem('obsidianscout:lang') || 'en').then(() => applyTranslations());
    restoreScrollPositions();
    scheduleIdle(() => {
        initChatUnreadPolling();
        initNotificationSocket();
        initThemeSync();
    });

    initCommandPalette();
    initNextMatchToast();
    initTeamHoverPreview();
    initFrostedSelects();

    if (typeof window !== "undefined") {
        window.Obsidianscout = window.Obsidianscout || {};
        window.Obsidianscout.loadEventAvatars = loadEventAvatars;
        window.Obsidianscout.getCachedTeamAvatar = getCachedTeamAvatar;
        window.Obsidianscout.applyAvatarsToContainer = applyAvatarsToContainer;
        window.Obsidianscout.isFrostedUi = isFrostedUi;
        window.Obsidianscout.isPageColorsEnabled = isPageColorsEnabled;
        window.Obsidianscout.setPageColorsEnabled = setPageColorsEnabled;
    }

    // Before the form's own handlers run (capture phase), note where the request count stands, so only the requests
    // the submit starts hold the spinner below, not a background poll or sync already under way.
    const submitStartSeq = new WeakMap();
    document.addEventListener("submit", (e) => {
        if (e.target && httpModule.requestSequence) submitStartSeq.set(e.target, httpModule.requestSequence());
    }, true);

    // Global form submit listener to automatically show button loading indicators
    document.addEventListener("submit", (e) => {
        const form = e.target;
        if (!form || form.getAttribute("data-no-loading") === "true") return;
        const submitter = e.submitter || form.querySelector('button[type="submit"], input[type="submit"]');
        if (submitter && submitter.getAttribute("data-no-loading") !== "true") {
            setButtonLoading(submitter, true);
            if (form.checkValidity && !form.checkValidity()) {
                setButtonLoading(submitter, false);
                return;
            }
            releaseSubmitterWhenSettled(submitter, submitStartSeq.get(form) ?? 0);
        }
    });

    // Dialogs (a review-before-submit, a confirm) shown and not containing the button, so the spinner can wait them out.
    function openDialogsOutside(btn) {
        return Array.from(document.querySelectorAll('[aria-modal="true"], dialog[open]')).filter((el) =>
            el.isConnected && !el.contains(btn) && el.getClientRects().length > 0 && !el.classList.contains("hidden"));
    }

    // The listener above can't know when a page's own submit handler is done, and many never turn the spinner off
    // (a save that closes its modal, or a "please pick a team" early return), which left the button disabled until a
    // reload. Turn it off once the requests the submit started have settled and no dialog it opened is still up,
    // unless the handler already did.
    function releaseSubmitterWhenSettled(btn, startSeq) {
        const token = `${Date.now()}-${Math.random()}`;
        btn.dataset.autoLoading = token;
        const waitIdle = httpModule.whenRequestsIdle
            ? () => httpModule.whenRequestsIdle(startSeq)
            : () => new Promise((resolve) => setTimeout(resolve, 1500));
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const stillOurs = () => btn.dataset.autoLoading === token;
        const dialogsBefore = new Set(openDialogsOutside(btn));
        const newDialogOpen = () => openDialogsOutside(btn).some((el) => !dialogsBefore.has(el));
        (async () => {
            // A short head start lets the handler send its request or open its dialog first (it may read a file before).
            await sleep(250);
            for (;;) {
                await waitIdle();
                if (!stillOurs()) return;
                if (!newDialogOpen()) break;
                // A dialog the submit opened: the save goes ahead (or not) when it closes. Wait, then give the
                // handler its head start again to send what the answer asked for.
                while (newDialogOpen() && stillOurs()) await sleep(200);
                await sleep(250);
            }
            delete btn.dataset.autoLoading;
            if (btn.dataset.loading === "true") setButtonLoading(btn, false);
        })();
    }

    // If native form validation fails (invalid event fires), instantly restore submit button and show toast on login
    let lastInvalidToastTime = 0;
    document.addEventListener("invalid", (e) => {
        const form = e.target.form;
        if (form) {
            const submitter = form.querySelector('button[type="submit"], input[type="submit"]');
            if (submitter) setButtonLoading(submitter, false);

            const isLoginPage = (document.body && (document.body.dataset.page === "login" || document.body.classList.contains("login-page"))) ||
                (typeof window !== "undefined" && window.location && (window.location.pathname === "/login" || window.location.pathname === "/login.html" || window.location.pathname.endsWith("/login.html") || window.location.pathname.endsWith("/login")));

            if (isLoginPage) {
                const now = Date.now();
                if (now - lastInvalidToastTime > 1500) {
                    lastInvalidToastTime = now;
                    const errorMsg = e.target.validationMessage ||
                        (window.Obsidianscout && typeof window.Obsidianscout.t === 'function'
                            ? window.Obsidianscout.t('login.fill_required_fields', 'Please fill in all required fields.')
                            : 'Please fill in all required fields.');
                    showToast(errorMsg, "error");
                }
            }
        }
    }, true);

    // When a user interacts with or edits a form after an error, reset any stuck loading state on that form's submit buttons
    document.addEventListener("input", (e) => {
        const form = e.target.form;
        if (form) {
            form.querySelectorAll('button[data-loading="true"], button.is-loading, input[type="submit"][data-loading="true"]').forEach((btn) => {
                setButtonLoading(btn, false);
            });
        }
    });
    document.addEventListener("change", (e) => {
        const form = e.target.form;
        if (form) {
            form.querySelectorAll('button[data-loading="true"], button.is-loading, input[type="submit"][data-loading="true"]').forEach((btn) => {
                setButtonLoading(btn, false);
            });
        }
    });

    // Run background cache synchronization every 5 minutes
    setInterval(syncOfflineCache, 300000);
}

if (document.readyState === 'loading') {
    document.addEventListener("DOMContentLoaded", () => {
        initMaterialIcons();
        injectLiquidGlassSVG();
        loadAndRenderBanners();
        initHapticDelegation();
        onDOMContentLoaded();
    });
} else {
    initMaterialIcons();
    injectLiquidGlassSVG();
    loadAndRenderBanners();
    initHapticDelegation();
    onDOMContentLoaded();
}



