/**
 * Smooth navigation (feature flag soft_navigation): pages open inside the current document. Every page has to come out
 * the same as when it is opened normally, and leave nothing running behind it.
 */
import assert from 'node:assert/strict';
import { ROLE_PAGES, SUPERADMIN_ONLY } from '../lib/access.mjs';
import { pickMatchAndTeam } from '../lib/scouting.mjs';

const COOKIE = 'os_soft_nav';
const WITHOUT_SIDEBAR = ['public-data'];

/** Counts what is listening on the document or the lasting sidebar, or ticking, whoever started it. */
function countLeaks() {
  const counts = window.__counts = { listeners: 0, intervals: 0, sockets: 0 };
  const listeners = new Map();
  const idOf = (() => { const ids = new WeakMap(); let next = 0; return (fn) => ids.get(fn) || (ids.set(fn, ++next), next); })();
  const { addEventListener: add, removeEventListener: remove } = EventTarget.prototype;
  const nameOf = (target) => (target === window ? 'window' : target === document ? 'document' : `sidebar${idOf(target)}`);
  const key = (target, type, fn, options) => `${nameOf(target)}|${type}|${idOf(fn)}|${!!(options === true || options?.capture)}`;
  const shared = (target) => target === window || target === document || target === undefined || !!target.closest?.('.sidebar');
  EventTarget.prototype.addEventListener = function (type, fn, options) {
    if (shared(this) && fn && !options?.once && !options?.signal) { listeners.set(key(this ?? window, type, fn, options), true); counts.listeners = listeners.size; }
    return add.call(this ?? window, type, fn, options);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, options) {
    if (shared(this) && fn) { listeners.delete(key(this ?? window, type, fn, options)); counts.listeners = listeners.size; }
    return remove.call(this ?? window, type, fn, options);
  };
  const intervals = new Set();
  const { setInterval: start, clearInterval: stop } = window;
  window.setInterval = (...args) => { const id = start(...args); intervals.add(id); counts.intervals = intervals.size; return id; };
  window.clearInterval = (id) => { intervals.delete(id); counts.intervals = intervals.size; stop(id); };
  window.WebSocket = class extends WebSocket { constructor(...args) { super(...args); counts.sockets += 1; } };
}

/** What a page is made of, without the numbers and times that differ between two visits. */
const describePage = (actor) => actor.page.evaluate(() => ({
  title: document.title,
  page: document.body.dataset.page,
  active: [...document.querySelectorAll('.sidebar-nav .sidebar-link.active')].map((link) => link.getAttribute('href')).sort(),
  // Charts give their parts a random id on every draw.
  ids: [...document.querySelectorAll('main [id]:not(.js-plotly-plot *), body > .modal-backdrop[id], body > .modal-overlay[id]')].map((el) => el.id).sort(),
  mains: document.querySelectorAll('main').length,
}));

export default function softNavigationWorkflows(world, step) {
  const setFlag = (state) => world.actor('superadmin').ok('PUT', '/api/admin/feature-flags/soft_navigation', { state, teams: [], percent: 0 });
  const stamp = (actor) => actor.page.evaluate(() => { window.__sameDocument = true; });
  const sameDocument = (actor) => actor.page.evaluate(() => window.__sameDocument === true);

  /** Moves on inside the document, the way a page's own script or a link does. */
  const go = async (actor, url) => {
    const name = url.split('?')[0].slice(1);
    await actor.page.evaluate((target) => { window.Obsidianscout.navigate(target); }, url);
    await actor.page.waitForFunction((view) => document.body?.dataset.softView === view && location.pathname === `/${view}`, name);
    await actor.settle();
  };

  const signIn = async (account, as) => {
    const actor = await world.signIn(account, { as });
    return actor;
  };

  const native = !world.configuration.smoothNavigation;

  step('smooth navigation: links are normal page loads while the flag is off', async () => {
    if (!native) return;
    const admin = world.actor('admin');
    await admin.open('/rankings');
    assert.equal(await admin.$('script[src^="/js/layout/router.js"]').count(), 0);
    await stamp(admin);
    await admin.page.evaluate(() => document.querySelector('.sidebar-link[data-page=teams]').click());
    await admin.page.waitForURL('**/teams');
    await admin.settle();
    assert.equal(await sameDocument(admin), false, 'a link is a normal page load');
  });

  step('smooth navigation: the flag reaches a browser that is already signed in', async () => {
    await setFlag('on');
    const smooth = await signIn('admin', 'smooth');
    await smooth.until(async () => (await smooth.context.cookies()).some((c) => c.name === COOKIE), 'the cookie');
    await smooth.open('/dashboard');
    assert.equal(await smooth.$('script[src^="/js/layout/router.js"]').count(), 1);
  }, { critical: false });

  step('smooth navigation: links, address, title, back, forward and reload', async () => {
    const smooth = world.actor('smooth');
    await smooth.open('/dashboard');
    await stamp(smooth);
    const click = async (page) => {
      await smooth.page.evaluate((name) => document.querySelector(`.sidebar-link[data-page="${name}"]`).click(), page);
      await smooth.page.waitForFunction((name) => document.body.dataset.softView === name, page);
      await smooth.settle();
    };
    const expectPage = async (page) => {
      await smooth.page.waitForFunction((name) => document.body.dataset.softView === name && location.pathname === `/${name}`, page);
      await smooth.settle();
      const state = await describePage(smooth);
      assert.ok(state.active.includes(`/${page}`), `${page} is highlighted: ${state.active}`);
      assert.ok(state.active.every((href) => href === `/${page}`), `only ${page} is highlighted: ${state.active}`);
    };
    const startTitle = await smooth.page.title();
    await click('teams');
    await expectPage('teams');
    assert.notEqual(await smooth.page.title(), startTitle);
    await click('rankings');
    await expectPage('rankings');
    await smooth.page.goBack({ waitUntil: 'commit' });
    await expectPage('teams');
    await smooth.page.goBack({ waitUntil: 'commit' });
    await expectPage('dashboard');
    await smooth.page.goForward({ waitUntil: 'commit' });
    await expectPage('teams');
    assert.ok(await sameDocument(smooth), 'all of it in one document');
    await smooth.page.reload();
    await expectPage('teams');
    assert.equal(await sameDocument(smooth), false);
    await stamp(smooth);
    await smooth.page.goBack({ waitUntil: 'commit' });
    await expectPage('dashboard');
  });

  step('smooth navigation: clicking quickly ends on the last link', async () => {
    const smooth = world.actor('smooth');
    await smooth.open('/dashboard');
    await smooth.page.evaluate(() => { for (const url of ['/teams', '/matches', '/rankings', '/events']) window.Obsidianscout.navigate(url); });
    await smooth.page.waitForFunction(() => document.body.dataset.softView === 'events' && location.pathname === '/events');
    await smooth.settle();
    assert.equal((await describePage(smooth)).mains, 1);
    await smooth.page.waitForTimeout(300);
    assert.equal(smooth.path(), '/events');
  });

  step('smooth navigation: focus and the page name follow', async () => {
    const smooth = world.actor('smooth');
    await smooth.open('/dashboard');
    await go(smooth, '/teams');
    await smooth.page.waitForTimeout(800);
    const result = await smooth.page.evaluate(() => ({
      focused: document.querySelector('main').contains(document.activeElement),
      outline: getComputedStyle(document.activeElement).outlineStyle,
      announced: document.getElementById('soft-nav-announcer').textContent, title: document.title,
      live: document.getElementById('soft-nav-announcer').getAttribute('aria-live'),
      current: [...document.querySelectorAll('.sidebar-nav [aria-current=page]')].map((el) => el.dataset.page),
    }));
    assert.ok(result.focused, 'focus is in the new page');
    assert.equal(result.outline, 'none', 'the title has no focus ring: it is not a control');
    assert.equal(result.announced, result.title);
    assert.equal(result.live, 'polite');
    assert.ok(result.current.length && result.current.every((page) => page === 'teams'));
  });

  step('smooth navigation: nothing jumps or is drawn again', async () => {
    const smooth = world.actor('smooth');
    await smooth.open('/dashboard');
    const tour = ['/teams', '/rankings', '/analytics', '/dashboard'];
    // The first round loads the pages' scripts.
    for (const url of tour) await go(smooth, url);
    const visit = async (url) => {
      await smooth.page.waitForTimeout(400);
      await smooth.page.evaluate(() => {
        scrollTo(0, 200);
        window.__seen = { shifts: [] };
        window.__kept = [...document.querySelectorAll('.sidebar .nav-avatar-link, main > .banner-container:not(.sync-status-host)')];
        window.__width = document.querySelector('main').getBoundingClientRect().width;
        const nameOf = (node) => { const el = node?.nodeType === 1 ? node : node?.parentElement; return el ? `${el.tagName}#${el.id}.${el.className}` : 'gone'; };
        window.__shifts = new PerformanceObserver((list) => list.getEntries().forEach((entry) => window.__seen.shifts.push(...entry.sources.map((s) => nameOf(s.node)))));
        window.__shifts.observe({ type: 'layout-shift' });
      });
      await go(smooth, url);
      await smooth.page.waitForTimeout(500);
      return smooth.page.evaluate(() => {
        window.__shifts.disconnect();
        const moving = document.getAnimations().filter((a) => Number.isFinite(a.effect.getComputedTiming().endTime) && document.querySelector('main').contains(a.effect.target));
        return {
          shifts: window.__seen.shifts,
          redrawn: window.__kept.filter((el) => !el.isConnected).map((el) => el.className),
          moving: moving.map((a) => a.effect.target.className),
          narrower: document.querySelector('main').getBoundingClientRect().width - window.__width,
        };
      });
    };
    const still = { shifts: [], redrawn: [], moving: [], narrower: 0 };
    for (const url of tour) {
      // On a busy computer the data can take longer than the page waits for it, so that alone gets more tries.
      let seen = await visit(url);
      for (let tries = 0; tries < 3 && seen.shifts.length; tries += 1) {
        await go(smooth, '/contact');
        seen = await visit(url);
      }
      assert.deepEqual(seen, still, url);
    }
  });

  // Three groups side by side, each comparing a smooth browser with one that loads every page normally.
  step('smooth navigation: every page comes out the same as a normal page load', async () => {
    const smoothSuper = await signIn('superadmin', 'smooth-super');
    const extra = ['prescout', 'prescout-scout', 'prescout-pit', 'prescout-qual', 'shared-links', `team?teamNumber=${world.red[0]}`];
    const adminPages = [...ROLE_PAGES.admin.filter((page) => !WITHOUT_SIDEBAR.includes(page)), extra.at(-1)];
    const half = Math.ceil(adminPages.length / 2);
    const plans = [
      [world.actor('smooth'), 'admin', adminPages.slice(0, half)],
      [await signIn('admin', 'smooth-admin'), 'admin', adminPages.slice(half)],
      [smoothSuper, 'superadmin', [...SUPERADMIN_ONLY, ...extra.slice(0, -1), 'config-migration', 'schema-history', 'alliance-edit']],
    ];
    const normals = [];
    for (const [index, [, account]] of plans.entries()) normals.push(await signIn(account, `normal-${index}`));
    const compare = async ([smooth, , pages], index) => {
      const normal = normals[index];
      const wrong = [];
      await smooth.open('/dashboard');
      await stamp(smooth);
      for (const page of pages) {
        const url = `/${page}`;
        // Not clearCookies(): it takes all cookies away for a moment, and a request sent just then is signed out.
        await normal.context.addCookies([{ name: COOKIE, value: '0', url: normal.baseUrl }]);
        assert.equal((await normal.context.cookies()).filter((c) => c.name === COOKIE).length, 1);
        await normal.open(url);
        assert.equal(await normal.$('body[data-soft-view]').count(), 0, `${page}: a normal page to compare with`);
        await go(smooth, url).catch((error) => { throw new Error(`${page}: ${error.message}`); });
        if (!(await sameDocument(smooth))) {
          wrong.push(`${page}: opened as a normal page load`);
          await stamp(smooth);
        }
        // Data can arrive in another order; what matters is where both end up.
        let expected;
        let actual;
        const differs = async () => {
          expected = await describePage(normal);
          actual = await describePage(smooth);
          return JSON.stringify(actual) !== JSON.stringify(expected);
        };
        for (let tries = 0; tries < 12 && await differs(); tries += 1) await smooth.page.waitForTimeout(250);
        if (await differs()) {
          const only = (a, b) => a.filter((id) => !b.includes(id)).slice(0, 8);
          wrong.push(`${page}: ${JSON.stringify({ missing: only(expected.ids, actual.ids), extra: only(actual.ids, expected.ids),
            title: [expected.title, actual.title], active: [expected.active, actual.active], mains: actual.mains })}`);
        }
      }
      return wrong;
    };
    assert.deepEqual((await Promise.all(plans.map(compare))).flat(), []);
    for (const name of ['smooth-super', 'smooth-admin', ...normals.map((actor) => actor.name)]) await world.closeActor(name);
  }, { timeout: 420_000 });

  step('smooth navigation: pages leave nothing running', async () => {
    const smooth = world.actor('smooth');
    await smooth.context.addInitScript(countLeaks);
    await smooth.open('/dashboard');
    await stamp(smooth);
    const tour = ['/rankings', '/graphs', '/chat', '/match-planning', '/battery-tracker', '/scout'];
    const visit = async () => { for (const url of tour) await go(smooth, url); await go(smooth, '/contact'); await smooth.page.waitForTimeout(500); };
    const measure = () => smooth.page.evaluate(() => ({ listeners: window.__counts.listeners, intervals: window.__counts.intervals,
      page: window.__obsidianRouter.active(), body: document.body.children.length }));
    // The first round loads the shared scripts and libraries, which stay.
    await visit();
    const before = await measure();
    for (let round = 0; round < 4; round += 1) await visit();
    assert.deepEqual(await measure(), before);
    assert.ok(await sameDocument(smooth), 'all of it in one document');
  });

  step('smooth navigation: a half-filled form is kept when leaving, and offered again', async () => {
    const smooth = world.actor('smooth');
    await smooth.open('/scout');
    await stamp(smooth);
    await pickMatchAndTeam(smooth, world.matches[0], world.teams[1]);
    await smooth.click('#scouting-tabs [data-tab=postmatch]');
    await smooth.fill('#scouting-form [name=postNotes]', 'Half a note');
    // Right away: the page has no time to save the draft by itself.
    await go(smooth, '/teams');
    await go(smooth, '/scout');
    assert.ok(await sameDocument(smooth));
    await smooth.page.waitForFunction(() => /draft/i.test(document.querySelector('main').innerText + [...document.body.children].map((el) => el.innerText || '').join(' ')));
  });

  step('smooth navigation: asks before dropping unsaved settings', async () => {
    const smooth = world.actor('smooth');
    await smooth.open('/admin-settings');
    // Stands in for the many settings that mark the page as changed: what counts is that the page is asked.
    await smooth.page.evaluate(() => {
      const box = document.querySelector('main form input[type=text], main form input[type=number], main input[type=checkbox]');
      box.dispatchEvent(new Event('input', { bubbles: true }));
      box.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const dirty = await smooth.page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
    if (!dirty) return;
    smooth.nextDialog(/./, { accept: false });
    await smooth.page.evaluate(() => window.Obsidianscout.navigate('/teams'));
    assert.equal(smooth.path(), '/admin-settings');
    smooth.nextDialog(/./, { accept: true });
    await go(smooth, '/teams');
  });

  step('smooth navigation: works offline, also when it was turned on after the pages were saved', async () => {
    const offline = await world.signIn('admin', { as: 'smooth-offline', serviceWorkers: 'allow' });
    const errors = [];
    offline.page.on('pageerror', (error) => errors.push(error.message));
    const inCache = (path) => offline.page.evaluate(async (wanted) => !!(await caches.match(wanted)), path);
    const allSmooth = () => offline.until(() => inCache('/__smooth-pages'), 'the pages to be saved for offline', 90_000);
    await offline.open('/dashboard');
    const refused = await offline.page.evaluate(() => navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).then(() => '', (error) => error.message));
    if (/SSL certificate/i.test(refused)) {
      // Browsers keep nothing for offline on a site whose certificate they don't trust, like this server's own.
      console.log(`  offline step skipped: ${refused}`);
      await world.closeActor('smooth-offline');
      return;
    }
    assert.equal(refused, '');
    await offline.page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await offline.until(() => offline.page.evaluate(() => !!navigator.serviceWorker.controller), 'the service worker to take over', 90_000);
    await offline.open('/dashboard');
    await allSmooth();
    // As a browser has them that saved its pages before the flag was turned on: without the cookie, normal pages.
    const tour = ['/teams', '/scout', '/rankings', '/my-stats', '/dashboard'];
    await offline.page.evaluate(async (paths) => {
      const cache = await caches.open((await caches.keys()).find((key) => key.startsWith('obsidianscout-shell-')));
      for (const path of paths) {
        const page = await fetch(`${path}?plain`, { credentials: 'omit', cache: 'no-store' });
        if ((await page.clone().text()).includes('data-soft-view')) throw new Error(`${path} should be a normal page here`);
        await cache.delete(path, { ignoreSearch: true });
        await cache.put(path, page);
        await cache.delete(`/views${path}.js`, { ignoreSearch: true });
      }
      await cache.delete('/__smooth-pages');
    }, tour);
    // Any page puts it right. This one isn't visited again below.
    await offline.open('/contact');
    await allSmooth();

    await offline.context.setOffline(true);
    try {
      // What each page shows without a connection when it is loaded in full, to compare with.
      const expected = {};
      for (const url of tour) {
        await offline.page.goto(url);
        await offline.page.waitForFunction(() => window.__obsidianRouter?.active());
        await offline.page.waitForTimeout(1500);
        expected[url] = await describePage(offline);
      }
      await stamp(offline);
      for (const url of tour) {
        await go(offline, url);
        assert.ok(await sameDocument(offline), `${url}: opened as a normal page load`);
        let actual;
        for (let tries = 0; tries < 20; tries += 1) {
          actual = await describePage(offline);
          if (JSON.stringify(actual) === JSON.stringify(expected[url])) break;
          await offline.page.waitForTimeout(250);
        }
        assert.deepEqual(actual, expected[url], `${url} without a connection`);
        assert.ok((await offline.page.locator('main').innerText()).trim(), `${url}: shows something`);
      }
      await offline.page.goBack();
      await offline.until(() => offline.path() === '/my-stats', 'going back');
      assert.ok(await sameDocument(offline), 'back stays in the document');
      // A full load without a connection comes from the same saved pages, and continues smoothly.
      await offline.page.reload();
      await offline.page.waitForFunction(() => window.__obsidianRouter?.active());
      await stamp(offline);
      await go(offline, '/teams');
      assert.ok(await sameDocument(offline), 'smooth after a reload');
      assert.deepEqual(errors, []);
    } finally {
      await offline.context.setOffline(false);
    }
    await world.closeActor('smooth-offline');
  }, { timeout: 300_000 });

  step('smooth navigation: turning the flag off brings normal page loads back', async () => {
    const smooth = world.actor('smooth');
    if (native) {
      await setFlag('off');
      await smooth.open('/dashboard');
      await smooth.until(async () => !(await smooth.context.cookies()).some((c) => c.name === COOKIE), 'the cookie to go');
      await smooth.open('/rankings');
      assert.equal(await smooth.$('script[src^="/js/layout/router.js"]').count(), 0);
    }
    await world.closeActor('smooth');
  });
}
