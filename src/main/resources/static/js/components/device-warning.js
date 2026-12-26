/**
 * Low-battery and low-storage warnings (#76) on the scouting pages, shown inside the sync status banner.
 * Battery: navigator.getBattery() (Chrome and Edge; skipped quietly where it doesn't exist). Storage:
 * navigator.storage.estimate(). The thresholds match scouting/DeviceStatusService.kt. A warning can be dismissed for
 * 30 minutes. Every few minutes the reading (and the count of unsent entries) goes to the server, which keeps it only
 * when the team turned on "Show scout device battery and storage".
 */
import { safeGetItem, safeSetItem } from '../base/storage.js';
import { t } from '../base/i18n.js';
import { request } from '../base/http.js';

export const BATTERY_WARN = 20;
export const BATTERY_URGENT = 10;
export const STORAGE_WARN_MB = 500;
export const STORAGE_URGENT_MB = 150;
const DISMISS_KEY = "obsidianscout:device_warning_dismissed_until";
const DISMISS_MS = 30 * 60 * 1000;
const REPORT_EVERY_MS = 5 * 60 * 1000;

let reading = { batteryPct: null, charging: null, freeStorageMb: null };
let started = false;
let lastReport = 0;

/** The most pressing warning for a reading, or null. Same rules as the server. */
export function warningFor(batteryPct, charging, freeStorageMb) {
    let battery = null;
    if (batteryPct != null && charging !== true) {
        if (batteryPct <= BATTERY_URGENT) battery = "urgent";
        else if (batteryPct <= BATTERY_WARN) battery = "warn";
    }
    let storage = null;
    if (freeStorageMb != null) {
        if (freeStorageMb < STORAGE_URGENT_MB) storage = "urgent";
        else if (freeStorageMb < STORAGE_WARN_MB) storage = "warn";
    }
    if (battery === "urgent") return { kind: "battery", level: "urgent" };
    if (storage === "urgent") return { kind: "storage", level: "urgent" };
    if (battery === "warn") return { kind: "battery", level: "warn" };
    if (storage === "warn") return { kind: "storage", level: "warn" };
    return null;
}

function esc(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function dismissed() {
    const until = Number(safeGetItem(DISMISS_KEY) || 0);
    return until > Date.now();
}

/** Banner HTML for the current reading, worded by the situation; "" when there's nothing to say. */
export function deviceWarningHtml(pendingTotal) {
    const w = warningFor(reading.batteryPct, reading.charging, reading.freeStorageMb);
    if (!w || dismissed()) return "";
    const pending = pendingTotal > 0
        ? t("device.pending", "{n} entries haven't uploaded. Sync now or show them as a QR code.").replace("{n}", pendingTotal)
        : "";
    let message;
    if (w.kind === "battery") {
        message = pendingTotal > 0
            ? `${t("device.battery", "Battery {pct}%.").replace("{pct}", reading.batteryPct)} ${pending}`
            : t("device.battery_plug_in", "Battery {pct}%: plug in before your next shift.").replace("{pct}", reading.batteryPct);
    } else {
        message = `${t("device.storage", "Only {mb} MB of storage left; photos may not save.").replace("{mb}", reading.freeStorageMb)} ${pending}`.trim();
    }
    const tone = w.level === "urgent" ? "banner-danger" : "banner-warning";
    const icon = w.kind === "battery" ? (w.level === "urgent" ? "battery_alert" : "battery_3_bar") : "sd_card_alert";
    return `
        <div class="banner-item ${tone} sync-status-item device-warning-item">
            <div class="banner-body">
                <div class="banner-message"><span class="material-symbols-outlined" aria-hidden="true" style="font-size:18px;vertical-align:-4px">${icon}</span> ${esc(message)}</div>
                <div class="sync-status-actions">
                    ${pendingTotal > 0 ? `<button type="button" class="btn" data-sync-action="sync">${esc(t("device.sync_now", "Sync now"))}</button>
                    <a class="btn ghost" href="/scout-history">${esc(t("device.show_qr", "Show as QR code"))}</a>` : ""}
                    ${w.kind === "battery" ? `<button type="button" class="btn ghost" data-device-action="tips">${esc(t("device.tips", "Battery tips"))}</button>` : ""}
                    <button type="button" class="btn ghost" data-device-action="dismiss">${esc(t("device.dismiss", "Hide for 30 minutes"))}</button>
                </div>
            </div>
        </div>`;
}

async function showTips() {
    const tips = [
        t("device.tip_1", "Turn the screen brightness down and close other apps."),
        t("device.tip_2", "Turn on battery saver. Scouting works offline, so you can also turn off Wi-Fi between uploads."),
        t("device.tip_3", "Ask your lead for a charger or power bank before your next shift.")
    ];
    await window.Obsidianscout.alertDialog(tips.map((x) => `- ${x}`).join("\n"));
}

async function read() {
    const next = { ...reading };
    try {
        if (navigator.getBattery) {
            const battery = await navigator.getBattery();
            next.batteryPct = Math.round(battery.level * 100);
            next.charging = !!battery.charging;
            if (!battery.__obsidianWired) {
                battery.__obsidianWired = true;
                const update = () => {
                    reading.batteryPct = Math.round(battery.level * 100);
                    reading.charging = !!battery.charging;
                    if (onChange) onChange();
                };
                battery.addEventListener("levelchange", update);
                battery.addEventListener("chargingchange", update);
            }
        }
    } catch (e) { /* not supported: no battery warning */ }
    try {
        if (navigator.storage && navigator.storage.estimate) {
            const est = await navigator.storage.estimate();
            if (est && typeof est.quota === "number" && typeof est.usage === "number") {
                next.freeStorageMb = Math.max(0, Math.round((est.quota - est.usage) / (1024 * 1024)));
            }
        }
    } catch (e) { /* not supported */ }
    reading = next;
}

let onChange = null;

async function report(pendingTotal) {
    if (window.Obsidianscout && Obsidianscout.hasFeature && !Obsidianscout.hasFeature("device_status")) return;
    if (Date.now() - lastReport < REPORT_EVERY_MS) return;
    if (reading.batteryPct == null && reading.freeStorageMb == null) return;
    lastReport = Date.now();
    try {
        await request("/api/user/device-status", {
            method: "POST",
            json: { ...reading, pendingEntries: pendingTotal || 0, platform: "web" },
            timeoutMs: 8000
        });
    } catch (e) { /* offline: try again later */ }
}

/**
 * Starts reading the battery and storage. [rerender] redraws the banner; [pendingTotal] returns the number of
 * entries still on this device.
 */
export function initDeviceWarning(rerender, pendingTotal) {
    onChange = rerender;
    if (started) return;
    started = true;
    document.addEventListener("click", (e) => {
        const btn = e.target.closest && e.target.closest("[data-device-action]");
        if (!btn) return;
        if (btn.dataset.deviceAction === "dismiss") {
            safeSetItem(DISMISS_KEY, String(Date.now() + DISMISS_MS));
            rerender();
        } else if (btn.dataset.deviceAction === "tips") {
            showTips();
        }
    });
    const tick = async () => {
        await read();
        rerender();
        report(typeof pendingTotal === "function" ? pendingTotal() : 0);
    };
    tick();
    setInterval(tick, 60 * 1000);
}
