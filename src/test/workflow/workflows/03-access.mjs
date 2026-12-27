import assert from 'node:assert/strict';
import { EVERYONE, OFF_BY_DEFAULT, ROLE_PAGES, servedPages, SPECIAL, SUPERADMIN_ONLY } from '../lib/access.mjs';

const ROLES = ['scout', 'custom', 'analytics', 'admin'];

/** Text that only shows up when a value is missing or a template was not filled in. */
async function brokenText(actor) {
  return actor.page.evaluate(() => {
    const text = document.body.innerText;
    return [/\bundefined\b/, /\bNaN\b/, /\[object Object\]/, /\$\{[^}]+\}/].filter((pattern) => pattern.test(text)).map(String);
  });
}

export default function accessWorkflows(world, step) {
  step('access: every page the server serves has a rule', () => {
    const known = new Set([...EVERYONE, ...Object.values(ROLE_PAGES).flat(), ...SUPERADMIN_ONLY, ...SPECIAL, ...OFF_BY_DEFAULT]);
    assert.deepEqual(servedPages().filter((page) => !known.has(page)), [], 'add the new pages to lib/access.mjs');
    const served = new Set(servedPages());
    assert.deepEqual([...known].filter((page) => !served.has(page)), [], 'these pages no longer exist');
  });

  const visitAll = async (actor, pages, allowed, signal) => {
    const wrong = [];
    for (const page of pages) {
      if (signal.aborted) return wrong; // out of time: don't keep browsing during the next steps
      const mayOpen = allowed.has(page);
      if (mayOpen) {
        await actor.open(`/${page}`);
        // Refused pages leave after half a second.
        await actor.page.waitForTimeout(700);
        if (actor.path() !== `/${page}`) { wrong.push(`${page}: sent to ${actor.path()} but should open`); continue; }
        const broken = await brokenText(actor);
        if (broken.length) wrong.push(`${page}: shows ${broken.join(', ')}`);
        if ((await actor.page.locator('body').innerText()).trim().length < 40) wrong.push(`${page}: blank`);
      } else {
        // The page may ask for its data before it knows it is off limits; the server refusing that is right.
        await actor.expecting(/^403 GET \/api\//, async () => {
          await actor.open(`/${page}`, { settle: false });
          const left = await actor.until(() => actor.path() !== `/${page}`, 'being sent away', 15_000).catch(() => false);
          if (!left) wrong.push(`${page}: opened but should be refused`);
        }, { required: false });
      }
    }
    return wrong;
  };

  step('access: each account type opens its own pages and is turned away from the rest', async (signal) => {
    const pages = servedPages().filter((page) => !SPECIAL.includes(page));
    const roles = [...ROLES, 'superadmin'];
    const results = await Promise.allSettled(roles.map((role) => visitAll(world.actor(role), pages, new Set(ROLE_PAGES[role] || pages), signal)));
    const wrong = results.flatMap(({ value, reason }, index) => (value || [reason.message]).map((line) => `${roles[index]}: ${line}`));
    assert.deepEqual(wrong, []);
  }, { timeout: 900_000 });

  step('access: says why a page was refused, once', async () => {
    const scout = world.actor('scout');
    await scout.expecting(/^403 GET \/api\//, async () => {
      await scout.open('/pick-list', { settle: false });
      await scout.until(() => scout.path() === '/dashboard', 'being sent away');
      await scout.$('.access-notice').waitFor();
    }, { required: false });
    assert.ok((await scout.$('.access-notice').innerText()).length > 40);
    await scout.open('/dashboard');
    assert.equal(await scout.$('.access-notice').count(), 0);
  });

  step('access: the sidebar only offers pages the account can open', async () => {
    for (const role of ROLES) {
      const actor = world.actor(role);
      await actor.open('/dashboard');
      const shown = await actor.page.evaluate(() => [...document.querySelectorAll('.sidebar-nav .sidebar-link[data-page]:not(.pinned-link)')]
        .filter((link) => link.dataset.roleHidden !== 'true' && link.style.display !== 'none').map((link) => new URL(link.href).pathname.slice(1)));
      assert.ok(shown.length > 5, `${role} has a sidebar`);
      assert.deepEqual(shown.filter((page) => !ROLE_PAGES[role].includes(page)), [], `${role} is offered pages it cannot open`);
    }
  });

  step('access: every menu entry has a name', async () => {
    const actor = world.actor('admin');
    await actor.open('/dashboard');
    const names = await actor.page.evaluate(() => [...document.querySelectorAll('.sidebar-nav .sidebar-link-text')].map((item) => item.textContent.trim()));
    assert.deepEqual(names.filter((name) => !name || /^nav\./.test(name)), []);
  });

  step('access: the API enforces roles itself', async () => {
    const minimum = [
      ['analytics', 'GET', `/api/validation?eventKey=${world.event.key}`], ['analytics', 'POST', '/api/custom-analytics/reports', {}],
      ['analytics', 'POST', '/api/alliance-selection/picklist', {}], ['analytics', 'GET', `/api/data-validation/disagreements?eventKey=${world.event.key}`],
      ['analytics', 'GET', '/api/shares/team'],
      ['admin', 'GET', '/api/admin/users'], ['admin', 'POST', '/api/admin/users', {}], ['admin', 'PUT', '/api/settings', {}],
      ['admin', 'PUT', '/api/config', {}], ['admin', 'POST', '/api/events', {}], ['admin', 'POST', '/api/matches', {}],
      ['admin', 'POST', '/api/teams', {}], ['admin', 'POST', '/api/assignments', {}], ['admin', 'GET', '/api/admin/banners'],
      ['admin', 'POST', '/api/alliances', {}], ['admin', 'POST', '/api/event-info', {}], ['admin', 'POST', '/api/chat/groups', {}],
      ['superadmin', 'GET', '/api/admin/cluster/status'], ['superadmin', 'GET', '/api/admin/feature-flags/overview'],
      ['superadmin', 'GET', '/api/admin/security/summary'], ['superadmin', 'GET', '/api/admin/storage/overview'],
      ['superadmin', 'GET', '/api/admin/errors'], ['superadmin', 'GET', '/api/admin/email-settings'],
      ['superadmin', 'GET', '/api/admin/shared-api-keys'], ['superadmin', 'POST', '/api/admin/cluster/regenerate-keys', {}],
      ['superadmin', 'POST', '/api/admin/reset-database', {}], ['superadmin', 'GET', '/api/admin/cluster/nodes/local/app-config'],
    ];
    const rank = { scout: 0, custom: 0, analytics: 1, admin: 2, superadmin: 3 };
    for (const role of ROLES) {
      const actor = world.actor(role);
      await actor.open('/dashboard');
      for (const [needs, method, path, body] of minimum) {
        if (rank[role] < rank[needs]) await actor.refused(403, method, path, body);
        // Reads are checked the other way round too. Writes have workflows of their own.
        else if (method === 'GET') await actor.ok(method, path);
      }
    }
    const superadmin = world.actor('superadmin');
    await superadmin.open('/dashboard');
    for (const [, method, path] of minimum) if (method === 'GET') await superadmin.ok(method, path);
  });

  step('access: a signed-in request without the CSRF token is refused', async () => {
    const scout = world.actor('scout');
    const status = await scout.expecting(/^403 POST \/api\/scouting/, () => scout.page.evaluate(async () => {
      const reply = await fetch('/api/scouting', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      await reply.text();
      return reply.status;
    }));
    assert.equal(status, 403);
  });

  step('access: an admin cannot reach accounts on another team', async () => {
    const admin = world.actor('admin');
    const partnerId = world.accounts.partner.userId;
    await admin.refused([403, 404], 'PUT', `/api/admin/users/${partnerId}`, { username: 'taken_over' });
    await admin.refused([403, 404], 'DELETE', `/api/admin/users/${partnerId}`);
    // Asking for another team is not an error, but the account must land on the admin's own team.
    const planted = await admin.ok('POST', '/api/admin/users', {
      username: 'wf_planted', teamNumber: world.partnerTeam, program: world.program, password: world.newPassword(), role: 'SCOUT', ageConfirmed: true,
    });
    assert.equal(planted.teamNumber, world.team);
    await admin.ok('DELETE', `/api/admin/users/${planted.id}`);
    const users = await admin.ok('GET', `/api/admin/users?teamNumber=${world.partnerTeam}`);
    assert.deepEqual(users.filter((user) => user.teamNumber !== world.team), []);
  });

  step('access: the page of one team opens for analysts and admins', async () => {
    const page = `/team?teamNumber=${world.red[1]}&eventKey=${world.event.key}`;
    for (const role of ['analytics', 'admin']) {
      const actor = world.actor(role);
      await actor.open(page);
      await actor.until(async () => (await actor.$('body').innerText()).includes(String(world.red[1])), 'the team number');
      assert.equal(actor.path(), '/team');
    }
  });
}
