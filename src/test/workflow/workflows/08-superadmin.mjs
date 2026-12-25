import assert from 'node:assert/strict';

export default function superadminWorkflows(world, step) {
  step('superadmin: a feature flag turns a feature off for everyone', async () => {
    const superadmin = world.actor('superadmin');
    const scout = world.actor('scout');
    const setFlag = async (state) => {
      await superadmin.open('/feature-flags');
      const card = '.ff-flag-card[data-key=my_stats]';
      await superadmin.click(`${card} .ff-seg-btn[data-state=${state}]`);
      await superadmin.during('PUT', '/api/admin/feature-flags/my_stats', () => superadmin.click(`${card} .ff-save-btn`));
      await superadmin.settle();
    };
    await scout.open('/dashboard');
    const stats = `/api/user/my-stats?eventKey=${world.event.key}`;
    await scout.ok('GET', stats);
    await setFlag('off');
    try {
      await scout.refused([403, 404], 'GET', stats);
    } finally {
      await setFlag('on');
    }
    await scout.ok('GET', stats);
  });

  step('admin: the team AI key panel shows up in Admin Settings', async () => {
    const admin = world.actor('admin');
    await admin.open('/admin-settings');
    assert.equal(await admin.$('#team-ai-save').count(), 1);
  });

  step('server: saves that arrive at the same moment all succeed', async () => {
    const scout = world.actor('scout');
    await scout.open('/dashboard');
    const statuses = await scout.page.evaluate(async () => {
      const token = decodeURIComponent(document.cookie.match(/XSRF-TOKEN=([^;]+)/)?.[1] || '');
      const save = () => fetch('/api/chat/read', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: JSON.stringify({ groupName: 'general' }),
      }).then((reply) => reply.status);
      const seen = [];
      for (let round = 0; round < 20; round += 1) seen.push(...await Promise.all(Array.from({ length: 12 }, save)));
      return seen;
    });
    const failed = statuses.filter((status) => status !== 200);
    assert.deepEqual(failed, [], `${failed.length} of ${statuses.length} saves failed`);
  });

  step('scout: a page does not show old data when the server refuses it', async () => {
    const superadmin = world.actor('superadmin');
    const scout = world.actor('scout');
    const url = `/api/user/my-stats?eventKey=${world.event.key}`;
    const ask = () => scout.page.evaluate((path) => window.Obsidianscout.request(path, { forceRefresh: true }).then(() => 200, (error) => error.status), url);
    await scout.open('/dashboard');
    assert.equal(await ask(), 200);
    await superadmin.ok('PUT', '/api/admin/feature-flags/my_stats', { state: 'off', teams: [], percent: 0 });
    try {
      assert.equal(await scout.expecting(/^404 GET \/api\/user\/my-stats/, ask), 404);
    } finally {
      await superadmin.ok('PUT', '/api/admin/feature-flags/my_stats', { state: 'on', teams: [], percent: 0 });
    }
  });

  step('superadmin: keeps form presets', async () => {
    const superadmin = world.actor('superadmin');
    await superadmin.open('/default-configs');
    await superadmin.click('#btn-create-preset');
    await superadmin.fill('#preset-name', 'Workflow preset');
    await superadmin.select('#preset-program', world.program);
    await superadmin.during('POST', /default-configs|presets/, () => superadmin.click('#btn-save-modal'));
    await superadmin.settle();
    await superadmin.until(async () => (await superadmin.$('#preset-list').innerText()).includes('Workflow preset'), 'the preset');
  });

  step('superadmin: the monitoring pages load', async () => {
    const superadmin = world.actor('superadmin');
    for (const page of ['server-insights', 'storage-manager', 'cluster-management', 'error-reports', 'load-profiler', 'blob-storage', 'redis-status', 'fcm-settings', 'migration']) {
      await superadmin.open(`/${page}`);
      assert.equal(superadmin.path(), `/${page}`);
      assert.equal(await superadmin.$('#superadmin-locked:visible').count(), 0);
    }
  });

  step('superadmin: sees users of every team, admins only their own', async () => {
    const superadmin = world.actor('superadmin');
    await superadmin.open('/users');
    const all = await superadmin.ok('GET', '/api/admin/users?limit=100');
    assert.ok(new Set(all.map((user) => user.teamNumber)).size >= 3);
    const admin = world.actor('admin');
    await admin.open('/users');
    const own = await admin.ok('GET', '/api/admin/users?limit=100');
    assert.deepEqual([...new Set(own.map((user) => user.teamNumber))], [world.team]);
  });

  step('admin: a changed role takes effect, and a deleted account cannot sign in', async () => {
    const admin = world.actor('admin');
    const joiner = world.accounts.joiner;
    await admin.open('/users');
    await admin.click(`[data-action=edit][data-id="${joiner.userId}"]`);
    await admin.select('#edit-role', 'ANALYTICS');
    await admin.during('PUT', `/api/admin/users/${joiner.userId}`, () => admin.click('#edit-save-btn'));
    joiner.role = 'ANALYTICS';
    const promoted = await world.signIn('joiner');
    await promoted.open('/graphs');
    assert.equal(promoted.path(), '/graphs');
    await world.closeActor('joiner');

    await admin.open('/users');
    admin.nextDialog(/./);
    await admin.during('DELETE', `/api/admin/users/${joiner.userId}`, () => admin.click(`[data-action=delete][data-id="${joiner.userId}"]`));
    const gone = await world.visitor('joiner');
    await gone.expecting(/^401 POST \/api\/auth\/login/, () => world.submitLogin(gone, joiner, { status: 401 }));
    await world.closeActor('joiner');
  });
}
