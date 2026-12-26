import assert from 'node:assert/strict';
import { confirmReview, fillMatchForm, FORMS, pickMatchAndTeam, plannedEntry, points, submitMatch } from '../lib/scouting.mjs';

const CONFIG_API = { game: '/api/config', pit: '/api/pit-config', qual: '/api/qual-config' };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const entriesOf = (actor, world, kind = 'scouting') => actor.ok('GET', `/api/${kind}?eventKey=${world.event.key}`);
const find = (entries, match, team) => entries.find((entry) => entry.matchKey === match.matchKey && entry.targetTeamNumber === team);

async function saveForm(admin, kind, fields) {
  await admin.open('/admin-settings');
  await admin.click('#tab-config');
  await admin.click(`[data-config-kind=${kind}]`);
  await admin.settle();
  await admin.click('#btn-raw-editor');
  const current = JSON.parse(await admin.$('#config-editor').inputValue());
  await admin.fill('#config-editor', JSON.stringify({ ...current, fields }, null, 2));
  await admin.$('#config-editor').blur();
  await admin.click('#config-save');
  await admin.until(async () => {
    const { fields: saved = [] } = await admin.ok('GET', `${CONFIG_API[kind]}?local=true`);
    return fields.every((field) => saved.some((item) => item.id === field.id));
  }, `the ${kind} form to be saved`);
}

async function assign(admin, world, { type, account, match, team }) {
  await admin.click('#new-assignment-btn');
  await admin.select('#assignment-type', type);
  const suffix = { MATCH: '', PIT: 'pit-', QUALITATIVE: 'qual-' }[type];
  if (match) await admin.select(`#assignment-${suffix}match`, match.matchKey);
  await admin.select(`#assignment-${suffix}team`, String(team));
  await admin.select('#assignment-scouter', account.userId);
  await admin.during('POST', '/api/assignments', () => admin.click('#assignment-modal-submit'));
  await admin.settle();
}

export default function scoutingWorkflows(world, step) {
  step('admin: replaces the match, pit and qualitative forms', async () => {
    const admin = world.actor('admin');
    for (const [kind, fields] of Object.entries(FORMS)) await saveForm(admin, kind, fields);
  }, { critical: true });

  step('scout: the new form is what scouts get', async () => {
    const scout = world.actor('scout');
    await scout.open('/scout');
    await pickMatchAndTeam(scout, world.matches[0], world.red[0]);
    const names = await scout.$('#form-fields [name]').evaluateAll((inputs) => inputs.map((input) => input.name));
    for (const { id } of FORMS.game) assert.ok(names.includes(id), `${id} is on the form`);
  }, { critical: true });

  step('admin: assigns match, pit and qualitative scouting', async () => {
    const admin = world.actor('admin');
    await admin.open('/assignments');
    const [first, second] = world.matches;
    await assign(admin, world, { type: 'MATCH', account: world.accounts.scout, match: first, team: world.red[0] });
    await assign(admin, world, { type: 'PIT', account: world.accounts.scout, team: world.red[0] });
    await assign(admin, world, { type: 'QUALITATIVE', account: world.accounts.scout, match: first, team: world.blue[0] });
    await assign(admin, world, { type: 'MATCH', account: world.accounts.custom, match: second, team: world.red[1] });
    const { assignments } = await admin.ok('GET', `/api/assignments?eventKey=${world.event.key}`);
    assert.equal(assignments.length, 4);

    const mistaken = assignments.find((item) => item.assignedUserId === world.accounts.custom.userId);
    await admin.click('#tab-btn-list');
    // Undo brings it back without the server hearing of it; without Undo it goes a few seconds later.
    const row = admin.$(`.btn-delete[data-id="${mistaken.id}"]`);
    await row.first().click();
    await admin.click('.undo-toast-button');
    await row.first().waitFor();
    assert.equal((await admin.ok('GET', `/api/assignments?eventKey=${world.event.key}`)).assignments.length, 4);
    await admin.during('DELETE', `/api/assignments/${mistaken.id}`, () => admin.click(`.btn-delete[data-id="${mistaken.id}"]`));
    await admin.settle();
  });

  step('scout: sees only their own assignments', async () => {
    const scout = world.actor('scout');
    await scout.open('/my-assignments');
    const { assignments } = await scout.ok('GET', `/api/assignments/my?eventKey=${world.event.key}`);
    assert.deepEqual(assignments.map((item) => item.assignmentType).sort(), ['MATCH', 'PIT', 'QUALITATIVE']);
    await scout.click('#tab-btn-all');
    assert.match(await scout.$('#assignments-grid').innerText(), new RegExp(String(world.red[0])));
    assert.deepEqual((await world.actor('custom').ok('GET', `/api/assignments/my?eventKey=${world.event.key}`)).assignments, []);
  });

  step('scout: gets a calendar link that works without signing in, until it is turned off', async () => {
    const scout = world.actor('scout');
    await scout.open('/my-assignments');
    await scout.click('#calendar-btn');
    const response = await scout.during('POST', '/api/calendar/links', () => scout.click('[data-calendar=copy]'));
    const { path: link } = await response.json();
    assert.ok((await scout.$('.calendar-dialog input').inputValue()).endsWith(link));
    const calendar = async () => {
      const visitor = await world.visitor('calendar');
      const reply = await visitor.context.request.get(link);
      const text = await reply.text();
      await world.closeActor('calendar');
      return { status: reply.status(), type: reply.headers()['content-type'], text };
    };
    const feed = await calendar();
    assert.equal(feed.status, 200);
    assert.match(feed.type, /^text\/calendar/);
    assert.match(feed.text, /^BEGIN:VCALENDAR\r\n[\s\S]*END:VCALENDAR\r\n$/);
    assert.match(feed.text.replace(/\r\n /g, ''), new RegExp(`team ${world.red[0]}`));
    scout.nextDialog(/./);
    await scout.during('DELETE', '/api/calendar/links', () => scout.click('[data-calendar=off]'));
    assert.equal((await calendar()).status, 404);
    await scout.settle();
  });

  step('every account type: scouts a robot in the first match', async () => {
    const [match] = world.matches;
    const scouts = ['scout', 'custom', 'analytics', 'admin'];
    for (const [index, team] of world.teams.entries()) {
      const name = scouts[index % scouts.length];
      const plan = plannedEntry(world, team, match.matchNumber);
      const { saved, total } = await submitMatch(world.actor(name), match, team, { ...plan, notes: `from ${name}` });
      assert.equal(total, points(plan), 'the live points preview adds up');
      assert.equal(saved.data.autoScore, plan.auto);
      assert.equal(saved.data.teleopCycles, plan.teleop);
      assert.equal(saved.data.endgame, plan.endgame);
      assert.equal(saved.data.postNotes, `from ${name}`);
    }
    assert.equal((await entriesOf(world.actor('admin'), world)).length, world.teams.length);
  }, { critical: true, timeout: 300_000 });

  step('scout: the finished assignment is ticked off', async () => {
    const scout = world.actor('scout');
    const { assignments } = await scout.ok('GET', `/api/assignments/my?eventKey=${world.event.key}`);
    assert.equal(assignments.find((item) => item.assignmentType === 'MATCH').status, 'COMPLETED');
  });

  step('scout: opening the same robot again edits the entry instead of adding one', async () => {
    const scout = world.actor('scout');
    const [match] = world.matches;
    const before = (await entriesOf(scout, world)).length;
    await scout.open('/scout');
    await pickMatchAndTeam(scout, match, world.red[0]);
    await scout.click('#scouting-tabs [data-tab=postmatch]');
    assert.equal(await scout.$('#scouting-form [name=postNotes]').inputValue(), 'from scout');
    await scout.fill('#scouting-form [name=postNotes]', 'corrected by the scout');
    await scout.during('PUT', /^\/api\/scouting\//, async () => {
      await scout.click('#scout-submit');
      await confirmReview(scout);
    });
    const entries = await entriesOf(scout, world);
    assert.equal(entries.length, before);
    assert.equal(find(entries, match, world.red[0]).data.postNotes, 'corrected by the scout');
  });

  step('scout: keeps scouting without a connection and uploads later', async () => {
    const scout = world.actor('scout');
    const match = world.matches[1];
    const team = world.red[0];
    const plan = plannedEntry(world, team, match.matchNumber);
    const pending = () => scout.page.evaluate(() => window.Obsidianscout.readPendingQueue('pending_scouting_entries').length);
    await scout.open('/scout');
    await pickMatchAndTeam(scout, match, team);
    await scout.context.setOffline(true);
    try {
      await fillMatchForm(scout, { ...plan, notes: 'scouted offline' });
      await scout.click('#scout-submit');
      await confirmReview(scout);
      await scout.until(async () => (await pending()) === 1, 'the entry to be kept on the device');
    } finally {
      await scout.context.setOffline(false);
    }
    assert.equal(find(await entriesOf(world.actor('admin'), world), match, team), undefined, 'nothing reached the server yet');
    await scout.open('/cache-manager');
    await scout.click('#tab-btn-pending');
    if (await pending()) await scout.click('#btn-sync-all');
    await scout.until(async () => (await pending()) === 0, 'the entry to be uploaded');
    assert.equal(find(await entriesOf(scout, world), match, team).data.postNotes, 'scouted offline');
  });

  step('scout: "save on device" uploads exactly one copy', async () => {
    const scout = world.actor('scout');
    const match = world.matches[1];
    const team = world.blue[0];
    await scout.open('/scout');
    await pickMatchAndTeam(scout, match, team);
    await fillMatchForm(scout, { ...plannedEntry(world, team, match.matchNumber), notes: 'saved on device' });
    await scout.click('#scout-save-offline');
    await confirmReview(scout);
    await scout.settle();
    await scout.open('/cache-manager');
    await scout.click('#tab-btn-pending');
    const pending = () => scout.page.evaluate(() => window.Obsidianscout.readPendingQueue('pending_scouting_entries').length);
    if (await pending()) await scout.click('#btn-sync-all');
    await scout.until(async () => (await pending()) === 0, 'the entry to be uploaded');
    const copies = (await entriesOf(scout, world)).filter((entry) => entry.matchKey === match.matchKey && entry.targetTeamNumber === team);
    assert.equal(copies.length, 1);
  });

  step('scout: pit scouts a robot with a photo', async () => {
    const scout = world.actor('scout');
    await scout.open('/pit-scout');
    await scout.select('#team-select', String(world.red[0]));
    await scout.settle();
    await scout.select('#pit-scouting-form [name=driveTrain]', 'swerve');
    await scout.fill('#pit-scouting-form [name=robotWeight]', 115);
    await scout.$('#pit-scouting-form [name=hasAuto]').check();
    await scout.fill('#pit-scouting-form [name=pitNotes]', 'neat wiring');
    await scout.$('.image-upload-field-container input[type=file]').first().setInputFiles({ name: 'robot.png', mimeType: 'image/png', buffer: PNG });
    await scout.until(async () => (await scout.$('#pit-scouting-form [name=robotPhoto]').inputValue()).length > 20, 'the photo to be read');
    const response = await scout.during('POST', '/api/pit-scouting', async () => {
      await scout.click('#pit-submit');
      await confirmReview(scout);
    });
    const saved = await response.json();
    assert.equal(saved.data.driveTrain, 'swerve');
    assert.equal(saved.data.robotWeight, 115);
    assert.equal(saved.data.hasAuto, true);

    // Wherever the server keeps photos, a teammate must be able to load it.
    const analytics = world.actor('analytics');
    await analytics.open('/pit-data');
    const [entry] = await entriesOf(analytics, world, 'pit-scouting');
    const size = await analytics.page.evaluate(async (source) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      return image.naturalWidth;
    }, entry.data.robotPhoto);
    assert.ok(size > 0, 'the photo loads');
  });

  step('scout: writes qualitative notes for one robot and for a whole alliance', async () => {
    const scout = world.actor('scout');
    const [match] = world.matches;
    await scout.open('/qual-scout');
    await scout.click('[data-scope=team]');
    await pickMatchAndTeam(scout, match, world.blue[0]);
    await scout.fill('#form-fields [name=driveNotes]', 'smooth driving');
    await scout.during('POST', '/api/qual-scouting', async () => {
      await scout.click('#scout-submit');
      await confirmReview(scout);
    });
    await scout.settle();

    await scout.open('/qual-scout');
    await scout.click('[data-scope=red]');
    await scout.select('#match-select', match.matchKey);
    await scout.settle();
    for (const team of world.red) await scout.fill(`#form-fields [data-team-number="${team}"] [name=driveNotes]`, `notes on ${team}`);
    await scout.during('POST', '/api/qual-scouting/batch', async () => {
      await scout.click('#scout-submit');
      await confirmReview(scout);
    });
    const entries = await entriesOf(scout, world, 'qual-scouting');
    assert.equal(entries.length, world.red.length + 1);
    for (const team of world.red) assert.equal(find(entries, match, team).data.driveNotes, `notes on ${team}`);
  });

  step('admin: edits and deletes entries on the data page', async () => {
    const admin = world.actor('admin');
    const match = world.matches[2];
    const team = world.red[1];
    const { saved } = await submitMatch(admin, match, team, { auto: 1, teleop: 1, endgame: 'Fail', notes: 'to be deleted' });

    await admin.open('/match-data');
    await admin.fill('#team-search', team);
    await admin.fill('#match-filter', match.matchNumber);
    await admin.$('tr.clickable-row').filter({ hasText: String(team) }).first().click();
    await admin.click('#btn-edit-match-entry');
    await admin.fill('#edit-entry-form [name=postNotes]', 'edited by the admin');
    await admin.during('PUT', `/api/scouting/${saved.id}`, () => admin.click('#btn-save-edit'));
    await admin.settle();
    const edited = find(await entriesOf(admin, world), match, team);
    assert.equal(edited.data.postNotes, 'edited by the admin');
    assert.equal(edited.data.autoScore, 1, 'the other answers are untouched');

    await admin.$('tr.clickable-row').filter({ hasText: String(team) }).first().click();
    admin.nextDialog(/./);
    await admin.during('DELETE', `/api/scouting/${saved.id}`, () => admin.click('#btn-delete-match-entry'));
    await admin.settle();
    assert.equal(find(await entriesOf(admin, world), match, team), undefined);
  });

  step('scouts: nobody can change or delete a teammate\'s entry', async () => {
    const entries = await entriesOf(world.actor('admin'), world);
    const adminsOwn = entries.find((entry) => entry.data.postNotes === 'from admin');
    const custom = world.actor('custom');
    await custom.open('/scout');
    await custom.refused([403, 404], 'PUT', `/api/scouting/${adminsOwn.id}`, { data: { ...adminsOwn.data, postNotes: 'changed' } });
    await custom.refused([403, 404], 'DELETE', `/api/scouting/${adminsOwn.id}`);
  });

  step('scouts: the rest of the event is scouted', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/scout');
    const have = await entriesOf(analytics, world);
    for (const match of world.matches.slice(1, 3)) {
      for (const team of world.teams) {
        if (find(have, match, team)) continue;
        const plan = plannedEntry(world, team, match.matchNumber);
        await analytics.ok('POST', '/api/scouting', { data: {
          eventKey: world.event.key, matchKey: match.matchKey, matchNumber: match.matchNumber, targetTeamNumber: team,
          autoScore: plan.auto, teleopCycles: plan.teleop, endgame: plan.endgame, postNotes: '',
        } });
      }
    }
    assert.equal((await entriesOf(analytics, world)).length, world.teams.length * 3);
  }, { critical: true });
}
