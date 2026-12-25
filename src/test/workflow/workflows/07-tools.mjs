import assert from 'node:assert/strict';

export default function toolWorkflows(world, step) {
  step('admin: turns on match predictions and schedules a match that is still to come', async () => {
    const admin = world.actor('admin');
    await admin.open('/admin-settings');
    await admin.click('#tab-permissions');
    await admin.$('#settings-match-predictions').check();
    await admin.during('PUT', '/api/settings', () => admin.click('#permissions-save'));
    if (world.isFtc) {
      // The form can't save an FTC match yet (see the known issue in 02-onboarding.mjs).
      world.futureMatch = await admin.ok('POST', '/api/matches', {
        matchKey: '', eventKey: world.event.key, compLevel: 'qm', setNumber: 1, matchNumber: 40,
        scheduledTime: Date.UTC(new Date().getFullYear() + 1, 2, 6, 16) / 1000, redTeams: world.red.map(String), blueTeams: world.blue.map(String),
      });
      return;
    }
    await admin.open('/matches');
    await admin.click('#add-match-btn');
    await admin.select('#match-event-key', world.event.key);
    await admin.select('#match-comp-level', 'qm');
    await admin.fill('#match-number', 40);
    await admin.fill('#match-scheduled-time', `${new Date().getFullYear() + 1}-03-06T10:00`);
    for (const [index, team] of world.red.entries()) await admin.fill(`#match-red-team-${index + 1}`, team);
    for (const [index, team] of world.blue.entries()) await admin.fill(`#match-blue-team-${index + 1}`, team);
    const response = await admin.during('POST', '/api/matches', () => admin.click('#match-form [type=submit]'));
    world.futureMatch = await response.json();
  });

  step('scout: predicts a winner, and changes their mind', async () => {
    const scout = world.actor('scout');
    await scout.open('/match-predictions');
    await scout.select('#show-select', 'all');
    const choose = (side) => scout.during('PUT', '/api/match-predictions', () => scout.click(`.prediction-choice.${side}:not([disabled])`));
    await choose('red');
    await choose('blue');
    await scout.settle();
    await scout.open('/match-predictions');
    assert.equal(await scout.$('.prediction-choice.blue.selected').count(), 1);
    await scout.refused(400, 'PUT', '/api/match-predictions', { eventKey: world.event.key, matchKey: world.matches[0].matchKey, predictedWinner: 'green' });
    await scout.refused(404, 'PUT', '/api/match-predictions', { eventKey: world.event.key, matchKey: `${world.event.key}_qm99`, predictedWinner: 'red' });
    await scout.open('/prediction-leaderboard');
    assert.equal(scout.path(), '/prediction-leaderboard');
  });

  step('scout: sees their own statistics', async () => {
    const scout = world.actor('scout');
    await scout.open('/my-stats');
    const stats = await scout.ok('GET', `/api/user/my-stats?eventKey=${world.event.key}`);
    assert.ok(JSON.stringify(stats).length > 20);
  });

  step('admin: the pit tools stay hidden until switched on, then checklist and batteries are shared', async () => {
    const admin = world.actor('admin');
    const scout = world.actor('scout');
    for (const actor of [admin, scout]) {
      await actor.open('/config');
      await actor.during('PUT', '/api/user', () => actor.select('#personal-non-scouting-tools-pref', 'enabled'));
      await actor.settle();
    }
    await admin.open('/match-checklist');
    await admin.click('#checklist-tab-edit');
    // The editor saves over a live connection as people type; the server has it once a fresh page shows it.
    await admin.click('#checklist-starter');
    await admin.$('.checklist-edit-row').first().waitFor();
    await admin.until(async () => JSON.stringify(await admin.ok('GET', '/api/match-checklist/template')).length > 500, 'the lists to be saved');
    await admin.click('#checklist-tab-fill');
    await admin.select('#checklist-match', { index: 1 });
    await admin.settle();
    const box = admin.$('#checklist-fill-sections input[data-item]:not([disabled])').first();
    await box.check();
    const item = await box.getAttribute('data-item');
    const matchKey = await admin.$('#checklist-match').inputValue();
    await scout.open('/match-checklist');
    await scout.select('#checklist-match', matchKey);
    await scout.until(() => scout.$(`#checklist-fill-sections input[data-item="${item}"]`).isChecked(), 'the ticked item');

    await admin.open('/battery-tracker');
    await admin.fill('#battery-add-name', 'WF-1');
    await admin.click('#battery-add [type=submit]');
    await admin.until(async () => JSON.stringify(await admin.ok('GET', '/api/battery-tracker/inventory')).includes('WF-1'), 'the battery to be saved');
    await scout.open('/battery-tracker');
    await scout.until(async () => (await scout.$('#battery-inventory').innerText()).includes('WF-1')
      || (await scout.$('#battery-inventory input').evaluateAll((inputs) => inputs.map((input) => input.value))).includes('WF-1'), 'the battery');
  });

  step('admin: checklist items can be read while editing them', async () => {
    const admin = world.actor('admin');
    await admin.open('/match-checklist');
    await admin.click('#checklist-tab-edit');
    const { width } = await admin.$('.checklist-edit-row input[data-field=text]').first().boundingBox();
    assert.ok(width > 100, `the text box is ${Math.round(width)} pixels wide`);
  });

  step('scout: preferences follow the account to another device', async () => {
    const second = await world.signIn('scout', { as: 'scout-second-device' });
    await second.open('/config');
    assert.equal(await second.$('#personal-non-scouting-tools-pref').inputValue(), 'enabled');
    await world.closeActor('scout-second-device');
  });
}
