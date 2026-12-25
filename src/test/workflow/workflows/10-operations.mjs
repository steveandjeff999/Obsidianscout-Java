import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const count = async (actor, world) => (await actor.ok('GET', `/api/scouting?eventKey=${world.event.key}`)).length;

export default function operationWorkflows(world, step) {
  const enforcing = world.configuration.config.security.mode === 'enforce';

  step('admin: backs the team up, loses an entry, and restores it', async () => {
    const admin = world.actor('admin');
    const exportAs = async (format) => {
      await admin.open('/backup');
      await admin.select('#export-type', 'scouting');
      await admin.select('#export-format', format);
      const [download] = await Promise.all([admin.page.waitForEvent('download', { timeout: 60_000 }), admin.click('#btn-export')]);
      const file = path.join(world.workDir, download.suggestedFilename());
      await download.saveAs(file);
      await admin.settle();
      assert.ok(fs.statSync(file).size > 200);
      return file;
    };
    await exportAs('csv');
    const file = await exportAs('obsidiandb');
    const entries = await admin.ok('GET', `/api/scouting?eventKey=${world.event.key}`);
    const lost = entries[0];
    await admin.ok('DELETE', `/api/scouting/${lost.id}`);
    assert.equal(await count(admin, world), entries.length - 1);
    await admin.$('#import-file').setInputFiles(file);
    await admin.during('POST', /\/api\/admin\/import\/uploads\/[^/]+\/complete$/, () => admin.click('#btn-import'), { status: [200, 202] });
    await admin.until(async () => (await count(admin, world)) === entries.length, 'the entry to come back, and only that one', 60_000);
    const back = (await admin.ok('GET', `/api/scouting?eventKey=${world.event.key}`)).find((entry) => entry.matchKey === lost.matchKey && entry.targetTeamNumber === lost.targetTeamNumber);
    assert.equal(back.data.autoScore, lost.data.autoScore);
    await admin.settle();
  });

  step('scout: leaving a page while it loads does not make the next one think the server is down', async () => {
    const scout = world.actor('scout');
    await scout.open('/dashboard');
    const { page } = scout;
    await page.route('**/api/my-slow-request', () => {}); // never answered
    try {
      await page.evaluate(() => { window.Obsidianscout.request('/api/my-slow-request').catch(() => {}); });
      await page.waitForTimeout(300);
      await page.addInitScript(() => { 
        try {
          window.workflowStartedOffline = Boolean(sessionStorage.getItem('obsidianscout:server_offline_since'));
        } catch { /* storage is unavailable on about:blank */ }
      });
      await page.goto('/my-assignments');
      assert.equal(await page.evaluate(() => window.workflowStartedOffline), false);
    } finally {
      await page.unroute('**/api/my-slow-request');
      await scout.settle();
    }
  });

  step('server: a restart keeps the data and everyone signed in', async () => {
    const admin = world.actor('admin');
    await admin.open('/dashboard');
    const before = await count(admin, world);
    for (const actor of world.actors.values()) await actor.page.goto('about:blank');
    await world.server.restart();
    await admin.open('/dashboard');
    assert.equal(admin.path(), '/dashboard');
    assert.equal(await count(admin, world), before);
    const scout = world.actor('scout');
    await scout.open('/scout');
    assert.equal(scout.path(), '/scout');
  });

  step('security: guessing passwords is slowed down', async () => {
    const guesser = await world.visitor('guesser', { ip: '203.0.113.20' });
    await guesser.open('/login');
    const statuses = await guesser.expecting(/^4\d\d POST \/api\/auth\/login/, async () => {
      const seen = [];
      // Different made-up names, so this tests the limit per address and doesn't touch a real account.
      for (let i = 0; i < 12; i += 1) {
        seen.push((await guesser.api('POST', '/api/auth/login', { username: `nobody_${i}`, teamNumber: world.team, program: world.program, password: 'not-the-password' })).status);
      }
      return seen;
    });
    assert.ok(statuses.includes(401));
    assert.notEqual(statuses.at(-1), 401, `the last guesses are refused outright: ${statuses}`);
    await world.closeActor('guesser');
    const scout = await world.signIn('scout', { as: 'neighbour', ip: '203.0.113.21' });
    assert.equal(scout.path(), '/dashboard', 'other addresses are not affected');
    await world.closeActor('neighbour');
  });

  step('superadmin: blocks an address, and lets it back in when its owner asks', async () => {
    const superadmin = world.actor('superadmin');
    const ip = '198.51.100.77';
    const visitor = await world.visitor('blocked', { ip });
    await visitor.open('/login');
    assert.equal(visitor.path(), '/login');
    await superadmin.open('/server-insights#security');
    await superadmin.$('#sec-block-form').waitFor({ state: 'attached' });
    if (!(await superadmin.$('#sec-block-ip').isVisible())) await superadmin.$('[href="#security"], [data-tab=security]').first().click();
    await superadmin.fill('#sec-block-ip', ip);
    await superadmin.fill('#sec-block-reason', 'workflow test');
    await superadmin.during('POST', '/api/admin/security/blocks', () => superadmin.click('#sec-block-form [type=submit]'));
    if (enforcing) {
      await visitor.expecting(/^403 /, async () => {
        await visitor.open('/login');
        await visitor.$('#blocked-active').waitFor();
        await visitor.fill('#blocked-name', 'Pat Example');
        await visitor.fill('#blocked-message', 'Our whole pit shares this address.');
        // Sending it makes the browser solve a real proof-of-work challenge.
        await visitor.during('POST', '/api/security/unblock-request', () => visitor.click('#blocked-submit'));
      });
      await superadmin.open('/server-insights#security');
      const [request] = await superadmin.ok('GET', '/api/admin/security/unblock-requests?status=pending');
      assert.equal(request.ip, ip);
      await superadmin.ok('POST', `/api/admin/security/unblock-requests/${request.id}/approve`, { note: 'welcome back' });
    } else {
      const [block] = (await superadmin.ok('GET', '/api/admin/security/blocks?active=true')).filter((item) => JSON.stringify(item).includes(ip));
      assert.ok(block, 'the block is listed');
      await superadmin.ok('POST', `/api/admin/security/blocks/${block.id}/lift`, { reason: 'done' });
    }
    await visitor.until(async () => {
      await visitor.expecting(/^403 /, () => visitor.open('/login'), { required: false });
      return visitor.path() === '/login' && visitor.$('#login-submit').isVisible();
    }, 'the address to be let in', 45_000);
    await world.closeActor('blocked');
  });

  step('server: nothing went wrong behind the scenes', () => {
    assert.deepEqual([...new Set(world.serverErrors())], []);
  });
}
