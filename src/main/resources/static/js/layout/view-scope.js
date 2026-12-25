/**
 * Smooth navigation: one page's lifetime inside a document that outlives it.
 *
 * A page's scripts run as a function (routes/PageViews.kt) whose `document`, `window`, `setInterval` and so on are the
 * stand-ins made here. While the page is shown they behave like the real ones, and remember what the page started.
 * dispose() stops all of it. Code of a page that was left can still be waiting for a request; from then on its
 * `document` only finds that page's own old elements, and it can't start timers, move the browser or touch the page
 * that is showing now.
 */

const START_EVENTS = new Set(["DOMContentLoaded", "load"]);
const LEAVE_EVENTS = ["pagehide", "unload"];

/** Native methods only work on the object they belong to. Classes and the app's own functions are passed on as they are. */
function isNativeMethod(value) {
    return typeof value === "function" && !Object.prototype.hasOwnProperty.call(value, "prototype") &&
        /\[native code\]/.test(Function.prototype.toString.call(value));
}

/** [real] with some members replaced. overrides[name] is { get, set }. */
function standIn(real, overrides, { onSet } = {}) {
    const bound = new Map();
    const own = (name) => Object.prototype.hasOwnProperty.call(overrides, name);
    return new Proxy({}, {
        get(_target, name) {
            if (own(name)) return overrides[name].get();
            const value = real[name];
            if (!isNativeMethod(value)) return value;
            const known = bound.get(name);
            if (known && known.value === value) return known.method;
            const method = value.bind(real);
            bound.set(name, { value, method });
            return method;
        },
        set(_target, name, value) {
            if (own(name)) {
                if (overrides[name].set) overrides[name].set(value);
            } else if (onSet) {
                onSet(name, value);
            } else {
                real[name] = value;
            }
            return true;
        },
        has: (_target, name) => own(name) || name in real,
        deleteProperty: (_target, name) => delete real[name]
    });
}

const constant = (value) => ({ get: () => value });

/**
 * navigate(url, { replace }): how the page moves the browser. history: the router's own replaceState and pushState.
 * win: the real window (tests pass their own).
 */
export function createViewScope({ win = window, navigate, history: routerHistory, onError = (error) => win.reportError(error) }) {
    const doc = win.document;
    const listeners = new Set();
    const starts = [];
    const cleanups = new Set();
    const timeouts = new Set();
    const intervals = new Set();
    const frames = new Set();
    const idles = new Set();
    const created = new WeakSet();
    const globals = new Map();
    let ready = false;
    let loaded = false;
    let disposed = false;
    let remains = null;
    let lastUrl = null;

    const safely = (fn, ...args) => {
        try {
            return fn(...args);
        } catch (error) {
            onError(error);
        }
    };
    const callListener = (fn, target, event) => safely(() => (typeof fn === "function" ? fn.call(target, event) : fn.handleEvent(event)));

    // ---- Listeners ----

    const captureOf = (options) => (typeof options === "object" && options ? !!options.capture : !!options);
    const find = (target, type, fn, capture) => {
        for (const item of listeners) {
            if (item.target === target && item.type === type && item.fn === fn && item.capture === capture) return item;
        }
        return null;
    };
    const listenerMethods = (target) => ({
        addEventListener: constant((type, fn, options) => {
            if (disposed || !fn) return;
            // The document's own start is long past when a page is swapped in, so the scope starts the page itself.
            if (START_EVENTS.has(type) && (target === win || target === doc)) {
                if (type === "load" ? !loaded : !ready) starts.push({ target, type, fn });
                return;
            }
            const capture = captureOf(options);
            if (!find(target, type, fn, capture)) listeners.add({ target, type, fn, capture });
            target.addEventListener(type, fn, options);
        }),
        removeEventListener: constant((type, fn, options) => {
            const start = starts.findIndex((item) => item.target === target && item.type === type && item.fn === fn);
            if (start >= 0) starts.splice(start, 1);
            const capture = captureOf(options);
            const item = find(target, type, fn, capture);
            if (item) listeners.delete(item);
            target.removeEventListener(type, fn, options);
        })
    });

    // ---- Timers ----

    const timer = (pending, start, repeats) => (fn, ...rest) => {
        if (disposed) return 0;
        const id = start((...args) => {
            if (!repeats) pending.delete(id);
            if (!disposed) fn(...args);
        }, ...rest);
        pending.add(id);
        return id;
    };
    const stopper = (pending, stop) => (id) => {
        pending.delete(id);
        stop(id);
    };
    const timers = {
        setTimeout: timer(timeouts, (...a) => win.setTimeout(...a)),
        clearTimeout: stopper(timeouts, (id) => win.clearTimeout(id)),
        setInterval: timer(intervals, (...a) => win.setInterval(...a), true),
        clearInterval: stopper(intervals, (id) => win.clearInterval(id)),
        requestAnimationFrame: timer(frames, (...a) => win.requestAnimationFrame(...a)),
        cancelAnimationFrame: stopper(frames, (id) => win.cancelAnimationFrame(id))
    };
    if (win.requestIdleCallback) {
        timers.requestIdleCallback = timer(idles, (...a) => win.requestIdleCallback(...a));
        timers.cancelIdleCallback = stopper(idles, (id) => win.cancelIdleCallback(id));
    }

    // ---- Things that keep running until they are closed ----

    const closing = (name, close) => {
        const Native = win[name];
        if (!Native) return undefined;
        return class extends Native {
            constructor(...args) {
                super(...args);
                const stop = () => close(this);
                if (disposed) win.queueMicrotask(() => safely(stop));
                else cleanups.add(stop);
            }
        };
    };
    const classes = {};
    for (const name of ["MutationObserver", "ResizeObserver", "IntersectionObserver"]) classes[name] = closing(name, (it) => it.disconnect());
    for (const name of ["WebSocket", "EventSource", "BroadcastChannel"]) classes[name] = closing(name, (it) => it.close());

    // ---- The app's own API ----

    /** Subscriptions made through it end with the page. */
    const subscription = (method) => constant((...args) => {
        if (disposed) return () => {};
        const stop = win.Obsidianscout[method](...args);
        if (typeof stop !== "function") return stop;
        const cleanup = () => {
            // A draft is saved when a page closes; leaving it for another page is the same moment.
            if (stop.flush) safely(stop.flush);
            stop();
        };
        cleanups.add(cleanup);
        return () => {
            cleanups.delete(cleanup);
            stop();
        };
    });
    const apiOverrides = {
        liveRefresh: subscription("liveRefresh"),
        onInvalidate: subscription("onInvalidate"),
        startDraftAutosave: subscription("startDraftAutosave"),
        keepScreenAwake: constant(() => {
            if (disposed) return;
            cleanups.add(() => win.Obsidianscout.releaseScreenAwake && win.Obsidianscout.releaseScreenAwake());
            win.Obsidianscout.keepScreenAwake();
        })
    };
    let apiFor = null;
    let api = null;
    const getApi = () => {
        if (!win.Obsidianscout) return win.Obsidianscout;
        if (apiFor !== win.Obsidianscout) {
            apiFor = win.Obsidianscout;
            api = standIn(apiFor, apiOverrides);
        }
        return api;
    };

    // ---- document ----

    const quoted = (id) => (win.CSS && win.CSS.escape ? win.CSS.escape(id) : id);
    const remember = (el) => {
        created.add(el);
        return el;
    };
    const lookup = (method) => constant((...args) => (disposed && remains ? remains[method](...args) : doc[method](...args)));
    const place = (name) => ({ get: () => (disposed && remains ? remains : doc[name]) });
    const document = standIn(doc, {
        ...listenerMethods(doc),
        defaultView: { get: () => window },
        location: { get: () => location, set: (url) => location.assign(url) },
        readyState: { get: () => (ready ? "complete" : "loading") },
        title: { get: () => doc.title, set: (title) => { if (!disposed) doc.title = title; } },
        body: place("body"),
        head: place("head"),
        documentElement: place("documentElement"),
        getElementById: constant((id) => (disposed && remains ? remains.querySelector(`#${quoted(id)}`) : doc.getElementById(id))),
        querySelector: lookup("querySelector"),
        querySelectorAll: lookup("querySelectorAll"),
        getElementsByClassName: lookup("getElementsByClassName"),
        getElementsByTagName: lookup("getElementsByTagName"),
        createElement: constant((...args) => remember(doc.createElement(...args))),
        createElementNS: constant((...args) => remember(doc.createElementNS(...args)))
    });

    // ---- location and history ----

    const go = (url, replace = false) => {
        if (!disposed) navigate(new URL(url, win.location.href).href, { replace });
    };
    const partOf = (name) => ({
        get: () => (lastUrl || win.location)[name],
        set: (value) => {
            if (name === "hash") {
                if (!disposed) win.location.hash = value;
                return;
            }
            const url = new URL(win.location.href);
            url[name] = value;
            go(url.href);
        }
    });
    const toHref = constant(() => (lastUrl || win.location).href);
    const location = standIn(win.location, {
        href: { get: () => (lastUrl || win.location).href, set: (url) => go(url) },
        pathname: partOf("pathname"),
        search: partOf("search"),
        hash: partOf("hash"),
        assign: constant((url) => go(url)),
        replace: constant((url) => go(url, true)),
        reload: constant(() => { if (!disposed) win.location.reload(); }),
        toString: toHref,
        [Symbol.toPrimitive]: toHref
    });
    const history = standIn(win.history, {
        replaceState: constant((state, title, url) => { if (!disposed) routerHistory.replaceState(state, title, url); }),
        pushState: constant((state, title, url) => { if (!disposed) routerHistory.pushState(state, title, url); })
    });

    // ---- navigator ----

    const realNavigator = win.navigator;
    const media = realNavigator.mediaDevices && standIn(realNavigator.mediaDevices, {
        getUserMedia: constant(async (...args) => {
            const stream = await realNavigator.mediaDevices.getUserMedia(...args);
            const stop = () => stream.getTracks().forEach((track) => track.stop());
            if (disposed) stop();
            else cleanups.add(stop);
            return stream;
        })
    });
    const navigator = standIn(realNavigator, {
        ...(media ? { mediaDevices: constant(media) } : {}),
        ...(realNavigator.serviceWorker
            ? { serviceWorker: constant(standIn(realNavigator.serviceWorker, listenerMethods(realNavigator.serviceWorker))) }
            : {})
    });

    // ---- window ----

    const windowListeners = listenerMethods(win);
    const window = standIn(win, {
        ...windowListeners,
        ...Object.fromEntries(Object.entries({ ...timers, ...classes }).map(([name, value]) => [name, constant(value)])),
        window: { get: () => window },
        self: { get: () => window },
        globalThis: { get: () => window },
        document: constant(document),
        navigator: constant(navigator),
        history: constant(history),
        location: { get: () => location, set: (url) => go(url) },
        Obsidianscout: { get: getApi, set: (value) => { win.Obsidianscout = value; } }
    }, {
        // A page's globals would otherwise be there when it is opened again, or be mistaken for the next page's.
        onSet(name, value) {
            if (disposed) return;
            if (!globals.has(name)) globals.set(name, { existed: name in win, value: win[name] });
            win[name] = value;
        }
    });

    return {
        /** What the page's scripts see. Must match SCOPED_NAMES in routes/PageViews.kt. */
        env: {
            document, window, self: window, globalThis: window, location, history, navigator,
            get Obsidianscout() { return getApi(); },
            addEventListener: windowListeners.addEventListener.get(),
            removeEventListener: windowListeners.removeEventListener.get(),
            ...timers, ...classes
        },
        get disposed() { return disposed; },

        /** Every script has run: the page's own DOMContentLoaded, then its load. */
        start() {
            if (disposed || ready) return;
            ready = true;
            for (const type of ["DOMContentLoaded", "load"]) {
                if (type === "load") loaded = true;
                for (const item of starts.filter((start) => start.type === type)) {
                    if (disposed) return;
                    callListener(item.fn, item.target, new win.Event(type));
                }
            }
            starts.length = 0;
        },

        /** Whether the page wants a say before it is left, as it would when the tab is closed. */
        hasUnsavedChanges() {
            const event = new win.Event("beforeunload", { cancelable: true });
            let answer = "";
            Object.defineProperty(event, "returnValue", {
                get: () => answer,
                set: (value) => { answer = value; if (value) event.preventDefault(); }
            });
            for (const item of [...listeners]) if (item.target === win && item.type === "beforeunload") callListener(item.fn, win, event);
            return event.defaultPrevented;
        },

        handles: (type) => [...listeners].some((item) => item.type === type),
        owns: (el) => created.has(el),

        /** [oldRemains]: a detached element that will hold what is left of the page. */
        dispose(oldRemains) {
            if (disposed) return;
            for (const item of [...listeners]) if (LEAVE_EVENTS.includes(item.type)) callListener(item.fn, item.target, new win.Event(item.type));
            for (const cleanup of [...cleanups]) safely(cleanup);
            cleanups.clear();
            lastUrl = new URL(win.location.href);
            remains = oldRemains;
            disposed = true;
            for (const { target, type, fn, capture } of listeners) target.removeEventListener(type, fn, { capture });
            listeners.clear();
            starts.length = 0;
            timeouts.forEach((id) => win.clearTimeout(id));
            intervals.forEach((id) => win.clearInterval(id));
            frames.forEach((id) => win.cancelAnimationFrame(id));
            idles.forEach((id) => win.cancelIdleCallback(id));
            for (const pending of [timeouts, intervals, frames, idles]) pending.clear();
            for (const [name, before] of globals) {
                if (before.existed) win[name] = before.value;
                else delete win[name];
            }
            globals.clear();
        },

        /** For tests: what the page still has running. */
        active: () => ({ listeners: listeners.size, timers: timeouts.size + intervals.size + frames.size + idles.size, cleanups: cleanups.size })
    };
}
