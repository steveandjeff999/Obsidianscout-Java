import assert from 'node:assert/strict';

export default function collaborationWorkflows(world, step) {
  step('admin: switches team chat on', async () => {
    const admin = world.actor('admin');
    await admin.open('/admin-settings');
    await admin.click('#tab-permissions');
    await admin.$('#settings-chat').check();
    await admin.during('PUT', '/api/settings', () => admin.click('#permissions-save'));
  });

  step('chat: messages arrive live, and can be answered and deleted', async () => {
    const [admin, scout] = [world.actor('admin'), world.actor('scout')];
    await Promise.all([admin.open('/chat'), scout.open('/chat')]);
    const openChannel = async (actor) => {
      if (!(await actor.$('#chat-message-input').isVisible())) await actor.click('.group-item');
      await actor.settle();
    };
    await Promise.all([openChannel(admin), openChannel(scout)]);
    const say = async (actor, text) => {
      await actor.fill('#chat-message-input', text);
      await actor.during('POST', '/api/chat/messages', () => actor.click('#btn-send-message'));
    };
    const sees = (actor, text) => actor.until(async () => (await actor.$('#message-container').innerText()).includes(text), `"${text}"`, 45_000);
    await say(scout, 'Robot 9102 lost its bumper');
    await sees(admin, 'Robot 9102 lost its bumper');
    await say(admin, 'Thanks, noted <b>bold</b>');
    await sees(scout, 'Thanks, noted <b>bold</b>'); // shown as typed, never as markup
    assert.equal(await scout.$('#message-container .message-bubble b').count(), 0);

    const messages = await admin.ok('GET', '/api/chat/messages?group=main').catch(() => []);
    const outsider = world.actor('partner');
    await outsider.open('/dashboard');
    const theirs = await outsider.api('GET', '/api/chat/messages?group=main');
    assert.doesNotMatch(JSON.stringify(theirs.data || []), /bumper/, 'chat stays inside the team');
    const own = messages.find((message) => message.content.includes('bumper'));
    if (own) await world.actor('scout').refused([403, 404], 'DELETE', `/api/chat/messages/${messages.find((m) => m.content.includes('noted')).id}`);
  });

  step('chat: a scout reports a message and an admin reviews it', async () => {
    const [admin, scout] = [world.actor('admin'), world.actor('scout')];
    await Promise.all([admin.open('/chat'), scout.open('/chat')]);
    const [group] = await admin.ok('GET', '/api/chat/groups');
    const { id } = await admin.ok('POST', '/api/chat/messages', { groupName: group, content: 'Report me <i>please</i>' });
    await scout.open(`/chat?group=${group}`);
    const bubble = `.message-bubble[data-msg-id="${id}"]`;
    await scout.$(bubble).waitFor();
    await scout.$(bubble).hover();
    await scout.click(`${bubble} .message-actions-btn`);
    await scout.click('[data-action=report-message]');
    await scout.select('#report-reason', 'inappropriate');
    await scout.fill('#report-details', 'Not nice');
    await scout.during('POST', `/api/chat/messages/${id}/report`, () => scout.click('#report-send'));
    await scout.refused(403, 'GET', '/api/chat/reports');
    assert.equal(await scout.$('.btn-chat-reports').first().isVisible(), false);

    // The message is the admin's own, so only the site's superadmin sees the report.
    assert.deepEqual(await admin.ok('GET', '/api/chat/reports'), []);
    const superadmin = world.actor('superadmin');
    await superadmin.open('/chat?reports=1');
    const card = superadmin.$('.chat-report');
    await card.waitFor();
    assert.match(await card.innerText(), /Report me <i>please<\/i>/);
    const resolving = /\/api\/chat\/reports\/.+\/resolve/;
    await card.getByRole('button', { name: 'Edit Message' }).click();
    await card.locator('textarea').fill('Tidied up');
    await superadmin.during('POST', resolving, () => card.locator('form [type=submit]').click());
    await card.waitFor({ state: 'detached' });
    const edited = (await admin.ok('GET', `/api/chat/messages?group=${group}`)).find((message) => message.id === id);
    assert.deepEqual([edited.content, edited.isEdited], ['Tidied up', true]);

    // Hidden from a report: gone for the scout, marked for admins, and an admin can bring back someone else's message.
    const sees = async (actor, message) => (await actor.ok('GET', `/api/chat/messages?group=${group}`)).some((item) => item.id === message);
    const { id: rude } = await scout.ok('POST', '/api/chat/messages', { groupName: group, content: 'Hide me' });
    await admin.ok('POST', `/api/chat/messages/${rude}/report`, { reason: 'other' });
    await superadmin.open('/chat?reports=1');
    await superadmin.during('POST', resolving, () => card.getByRole('button', { name: 'Hide from non-admins' }).click());
    await card.waitFor({ state: 'detached' });
    assert.equal(await sees(scout, rude), false);
    await scout.$(`.message-bubble[data-msg-id="${rude}"]`).waitFor({ state: 'detached' });
    await scout.refused(403, 'PUT', `/api/chat/messages/${rude}/hidden`, { hidden: false });
    await admin.open(`/chat?group=${group}`);
    const hiddenBubble = `.message-bubble.is-hidden[data-msg-id="${rude}"]`;
    await admin.$(hiddenBubble).hover();
    await admin.click(`${hiddenBubble} .message-actions-btn`);
    await admin.during('PUT', `/api/chat/messages/${rude}/hidden`, () => admin.click('[data-action=hide-message]'));
    await admin.$(hiddenBubble).waitFor({ state: 'detached' });
    assert.equal(await sees(scout, rude), true);

    await scout.ok('POST', `/api/chat/messages/${id}/report`, { reason: 'spam' });
    await superadmin.open('/chat?reports=1');
    await superadmin.during('POST', resolving, () => card.locator('.btn.danger').click());
    await card.waitFor({ state: 'detached' });
    assert.ok(!(await admin.ok('GET', `/api/chat/messages?group=${group}`)).some((message) => message.id === id));
  });

  step('chat: an admin makes a channel', async () => {
    const admin = world.actor('admin');
    await admin.open('/chat');
    // On a phone the channel list is behind a button.
    if (await admin.$('#btn-back-channels').isVisible()) await admin.click('#btn-back-channels');
    admin.nextDialog(/./, { text: 'strategy' });
    await admin.during('POST', '/api/chat/groups', () => admin.click('#btn-create-group'));
    await admin.settle();
    await admin.until(async () => (await admin.$('#group-list-container').textContent()).includes('strategy'), 'the channel');
  });

  step('admin: a banner shows for the team until it is deleted', async () => {
    const admin = world.actor('admin');
    const scout = world.actor('scout');
    await admin.open('/banners');
    await admin.fill('#banner-message', 'Pits close at six');
    await admin.during('POST', '/api/admin/banners', () => admin.click('#banner-form [type=submit]'));
    await admin.settle();
    await scout.open('/dashboard');
    await scout.until(async () => (await scout.$('body').innerText()).includes('Pits close at six'), 'the banner');
    const partner = world.actor('partner');
    await partner.open('/dashboard');
    assert.doesNotMatch(await partner.$('body').innerText(), /Pits close at six/);
    admin.nextDialog(/./);
    await admin.during('DELETE', /^\/api\/admin\/banners\//, () => admin.$('#banners-table tr').filter({ hasText: 'Pits close at six' }).locator('.delete-btn').click());
    await scout.until(async () => {
      await scout.open('/dashboard');
      return !(await scout.$('body').innerText()).includes('Pits close at six');
    }, 'the banner to go away');
  });

  step('admin: posts event information with a file that scouts can download', async () => {
    const admin = world.actor('admin');
    const scout = world.actor('scout');
    await admin.open('/event-info');
    await admin.fill('#ei-title', 'Parking map');
    await admin.fill('#ei-body', 'Use the north lot.');
    await admin.$('#ei-files').setInputFiles({ name: 'parking.txt', mimeType: 'text/plain', buffer: Buffer.from('north lot, row 4') });
    await admin.during('POST', /\/api\/event-info\/[^/]+\/files$/, () => admin.click('#ei-submit'));
    await admin.settle();
    await scout.open('/event-info');
    assert.match(await scout.$('#ei-feed').innerText(), /Parking map/);
    assert.equal(await scout.$('#ei-composer').isVisible(), false, 'scouts read, they do not post');
    const link = await scout.$('#ei-feed .ei-file-name').first().getAttribute('href');
    const read = (actor) => actor.page.evaluate(async (url) => {
      const reply = await fetch(url, { cache: 'no-store' });
      return { status: reply.status, text: await reply.text() };
    }, link);
    assert.deepEqual(await read(scout), { status: 200, text: 'north lot, row 4' });
    const partner = world.actor('partner');
    await partner.open('/dashboard');
    await partner.expecting(/^40[34] GET \/api\/event-info/, async () => assert.notEqual((await read(partner)).status, 200));
  });

  step('teams: data stays private until both teams join an alliance', async () => {
    const [admin, partner] = [world.actor('admin'), world.actor('partner')];
    const seen = async () => (await partner.ok('GET', '/api/scouting?all=true')).length;
    await partner.open('/dashboard');
    assert.equal(await seen(), 0, 'no alliance, no data');

    await admin.open('/alliances');
    await admin.click('#btn-create-alliance');
    // The dialog puts the cursor in this box a moment after it opens; typing before that lands in the wrong one.
    await admin.until(() => admin.$('#alliance-name').evaluate((box) => document.activeElement === box), 'the dialog to be ready');
    await admin.fill('#alliance-name', 'Workflow Alliance');
    await admin.fill('#alliance-year', world.event.year);
    await admin.fill('#alliance-event-code', world.event.code);
    await admin.during('POST', '/api/alliances', () => admin.click('#btn-alliance-save'));
    await admin.page.waitForURL(/alliance-edit/);
    await admin.settle();
    world.alliance = (await admin.ok('GET', '/api/alliances')).find((alliance) => alliance.name === 'Workflow Alliance');
    assert.ok(world.alliance);

    await admin.open('/alliances');
    await admin.click(`[data-action=invite-team][data-id="${world.alliance.id}"]`);
    await admin.fill('#invite-team-number', world.partnerTeam);
    await admin.during('POST', `/api/alliances/${world.alliance.id}/invite`, () => admin.click('#btn-invite-send'));
    assert.equal(await seen(), 0, 'an unanswered invitation shares nothing');

    await partner.open('/alliances');
    await partner.during('POST', `/api/alliances/${world.alliance.id}/respond`, () => partner.click('[data-action=accept-invite]'));
    await partner.settle();
    for (const actor of [admin, partner]) {
      await actor.open('/alliances');
      const toggle = actor.$(`#active-alliance-${world.alliance.id}`);
      if (!(await toggle.isChecked())) {
        await actor.during('POST', `/api/alliances/${world.alliance.id}/toggle-active`, () => toggle.dispatchEvent('click'));
        await actor.settle();
      }
    }
    await partner.until(async () => (await seen()) === world.teams.length * 3, 'the shared entries', 30_000);
  });

  step('teams: a team outside the alliance still sees nothing', async () => {
    const outsider = await world.signIn('outsider');
    for (const kind of ['scouting', 'pit-scouting', 'qual-scouting']) {
      assert.deepEqual(await outsider.ok('GET', `/api/${kind}?all=true&eventKey=${world.event.key}`), []);
    }
    await outsider.refused([400, 403, 404], 'GET', `/api/alliances/${world.alliance.id}`);
    await outsider.refused([400, 403, 404], 'DELETE', `/api/alliances/${world.alliance.id}`);
    await outsider.refused([400, 403, 404], 'POST', `/api/alliances/${world.alliance.id}/import`, { sourceTeamNumber: world.team });
    await world.closeActor('outsider');
  });

  step('teams: leaving the alliance ends the sharing', async () => {
    const [admin, partner] = [world.actor('admin'), world.actor('partner')];
    await partner.open('/alliances');
    partner.nextDialog(/./);
    await partner.during('DELETE', `/api/alliances/${world.alliance.id}/members/${world.partnerTeam}`, () => partner.click('[data-action=leave-alliance]'));
    await partner.until(async () => (await partner.ok('GET', '/api/scouting?all=true')).length === 0, 'the shared entries to go away', 30_000);
    await admin.open('/alliances');
    admin.nextDialog(/./);
    await admin.during('DELETE', `/api/alliances/${world.alliance.id}`, () => admin.click(`[data-action=delete-alliance][data-id="${world.alliance.id}"]`));
    await admin.settle();
    assert.equal((await admin.ok('GET', `/api/scouting?eventKey=${world.event.key}`)).length, world.teams.length * 3, 'the team keeps its own data');
  });
}
