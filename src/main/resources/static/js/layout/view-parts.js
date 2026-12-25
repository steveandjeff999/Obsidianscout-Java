/**
 * Smooth navigation: marks what this page's own HTML put outside <main> (dialogs, mostly), so router.js can take it
 * away with the page, and the page's own <head> entries for the same reason. Runs while the page is still being
 * parsed, before shared scripts add their own elements.
 */
(function () {
    var parents = [document.body, document.querySelector(".app-shell")];
    parents.forEach(function (parent) {
        if (!parent) return;
        Array.prototype.forEach.call(parent.children, function (el) {
            if (el.tagName !== "SCRIPT" && !el.matches(".app-shell, .sidebar, main")) el.setAttribute("data-view-part", "");
        });
    });
    document.head.querySelectorAll('style, link[rel="stylesheet"], meta[name="description"], link[rel="canonical"]').forEach(function (el) {
        if (!/\/css\/app\.css/.test(el.getAttribute("href") || "")) el.setAttribute("data-view-head", "");
    });
})();
