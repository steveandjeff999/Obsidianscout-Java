import assert from 'node:assert/strict';
import { confirmReview, FORMS, pickMatchAndTeam } from '../lib/scouting.mjs';

const CONFIG_API = { game: '/api/config', pit: '/api/pit-config', qual: '/api/qual-config' };
const entriesOf = async (admin, world, kind = 'scouting') => (await admin.ok('GET', `/api/${kind}?eventKey=${world.event.key}`)).filter((entry) => JSON.stringify(entry).includes('"Guest'));

/** Opens a guest link the way someone does who got it in a message: a browser that has never been here. */
async function openLink(world, name, link, { pin, landing = '/guest/scout' } = {}) {
  const guest = await world.visitor(name);
  guest.calls = [];
  guest.page.on('request', (request) => { const { pathname } = new URL(request.url()); if (pathname.startsWith('/api/')) guest.calls.push(`${request.method()} ${pathname}`); });
  await guest.open(link.url);
  assert.equal(await guest.page.evaluate(() => window.location.hash), '', 'the token leaves the address bar');
  if (pin) {
    await guest.expecting('403 POST /api/guest/open', async () => {
      await guest.fill('#guest-pin', pin === '000000' ? '111111' : '000000');
      await guest.click('#guest-pin-form button');
    });
    assert.equal(await guest.$('#guest-pin-form').isVisible(), true, 'a wrong PIN can be tried again');
    await guest.fill('#guest-pin', pin);
    await guest.click('#guest-pin-form button');
  }
  await guest.page.waitForURL((url) => url.pathname === landing);
  await guest.settle();
  return guest;
}

// Is the server there, and what does it offer: the same answer for everyone.
const NOT_GUEST = /^\w+ \/api\/(?!guest\/|version$|auth\/status$)/;
const onlyGuestCalls = (guest) => assert.deepEqual([...new Set(guest.calls.filter((call) => NOT_GUEST.test(call)))], [], 'a guest browser only talks to the guest routes');

export default function guestLinkWorkflows(world, step) {
  const links = {};

  /** Fills in the open "Create a guest link" dialog and returns the link it shows. */
  async function create(admin, { title, role = 'SCOUT', pin, pages = [], qrOnly = false, untick = [] }) {
    await admin.click('[data-guest-link=create]');
    const form = admin.$('.guest-link-form');
    await form.waitFor();
    await admin.fill('#gl-title', title);
    await admin.select('#gl-role', role);
    await admin.fill('#gl-pin', pin || '');
    for (const page of pages) await form.locator(`[name=page][value="${page}"]`).check();
    if (qrOnly) await form.locator('[name=qr-only]').check();
    for (const id of untick) await form.locator(`[name^=field-][value="${id}"]`).uncheck();
    // It can't be made without saying the fields were checked.
    await form.locator('[type=submit]').click();
    assert.notEqual(await admin.$('.guest-link-error').innerText(), '');
    await form.locator('[name=confirmed]').check();
    const made = await (await admin.during('POST', '/api/guest-links', () => form.locator('[type=submit]').click())).json();
    await admin.$('.guest-link-qr canvas, .guest-link-qr img').first().waitFor({ state: 'attached' });
    const url = await admin.$('#gl-url').inputValue();
    assert.equal(url, `${new URL(admin.page.url()).origin}/guest#${made.token}`);
    await admin.click('.modal-backdrop.show [data-close]');
    return { ...made, url };
  }

  step('admin: guest links are hidden while the flag is off', async () => {
    const admin = world.actor('admin');
    for (const [kind, fields] of Object.entries(FORMS)) {
      const current = await admin.ok('GET', `${CONFIG_API[kind]}?local=true`);
      await admin.ok('PUT', CONFIG_API[kind], { configJson: JSON.stringify({ ...current, fields }) });
    }
    await world.actor('superadmin').ok('PUT', '/api/admin/feature-flags/guest_links', { state: 'off', teams: [], percent: 0 });
    await admin.open('/users');
    assert.equal(await admin.$('[data-guest-links-box]').isVisible(), false);
    await admin.refused(404, 'GET', '/api/guest-links');
    await world.actor('superadmin').ok('PUT', '/api/admin/feature-flags/guest_links', { state: 'on', teams: [], percent: 0 });
  }, { critical: true });

  step('admin: creates a guest link with a PIN on the Users page', async () => {
    const admin = world.actor('admin');
    await admin.open('/users');
    await admin.$('[data-guest-links-box]').waitFor();
    links.scout = await create(admin, { title: 'Volunteers', pin: '482913', untick: ['hasAuto'] });
    assert.equal(links.scout.hasPin, true);
    assert.equal(await admin.$('.guest-link').count(), 1);
  }, { critical: true });

  step('guest: scouts a match without an account', async () => {
    const guest = await openLink(world, 'guest', links.scout, { pin: '482913' });
    assert.match(await guest.$('#guest-banner').innerText(), new RegExp(String(world.team)));
    assert.equal(await guest.$('#guest-banner').count(), 1);
    const [match] = world.matches;
    await pickMatchAndTeam(guest, match, world.red[0]);
    assert.equal(await guest.$('#scouting-form [name=postNotes]').count(), 0, 'no box to type in');
    await guest.click('#scouting-tabs [data-tab=auto]');
    const plus = guest.$('.counter:has([name="autoScore"]) button').filter({ hasText: /^\+$/ });
    for (let i = 0; i < 4; i += 1) await plus.click();
    await guest.saveEvidence(world.evidenceDir, 'guest-form');
    await guest.during('POST', '/api/guest/scouting', async () => {
      await guest.click('#scout-submit');
      await confirmReview(guest);
    });
    await guest.$('.save-receipt').waitFor();
    await guest.settle();
    onlyGuestCalls(guest);

    const [entry, ...rest] = await entriesOf(world.actor('admin'), world);
    assert.equal(rest.length, 0);
    assert.equal(entry.targetTeamNumber, world.red[0]);
    assert.equal(entry.data.autoScore, 4);
    assert.doesNotMatch(JSON.stringify(entry), /external-url-/, 'the hidden account never shows');
  });

  step('guest: entries made without a connection go up later', async () => {
    const guest = world.actor('guest');
    await pickMatchAndTeam(guest, world.matches[0], world.red[1]);
    await guest.page.route('**/api/guest/scouting', (route) => route.abort('internetdisconnected'));
    await guest.click('#scout-submit');
    await confirmReview(guest);
    await guest.$('#guest-banner [data-guest-action=toggle]').waitFor();
    await guest.click('#guest-banner [data-guest-action=toggle]');
    assert.equal(await guest.$('.guest-unsent li').count(), 1);
    await guest.saveEvidence(world.evidenceDir, 'guest-waiting');
    await guest.page.unroute('**/api/guest/scouting');
    await guest.click('#guest-banner [data-guest-action=send]');
    await guest.$('.guest-unsent li').waitFor({ state: 'detached' });
    assert.equal((await entriesOf(world.actor('admin'), world)).length, 2);
    onlyGuestCalls(guest);
  });

  step('guest: reviews and uploads saved entries on the Local data page', async () => {
    const guest = world.actor('guest');
    const before = (await entriesOf(world.actor('admin'), world)).length;
    // Two robots of the match that nobody has scouted yet, saved without a connection.
    await guest.page.route('**/api/guest/scouting', (route) => route.abort('internetdisconnected'));
    for (const team of world.blue.slice(0, 2)) {
      await pickMatchAndTeam(guest, world.matches[0], team);
      await guest.click('#scout-submit');
      await confirmReview(guest);
      await guest.settle();
    }
    await guest.page.unroute('**/api/guest/scouting');
    guest.calls.length = 0;
    await guest.open('/guest/cache-manager');
    const rows = guest.$('#cache-entries-body tr');
    await rows.nth(1).waitFor();
    assert.equal(await rows.count(), 2, 'they wait here until the guest uploads them');
    for (const id of ['tab-btn-history', 'section-history', 'btn-export-cache', 'btn-import-cache', 'btn-check-server-pending']) assert.equal(await guest.$(`#${id}`).isVisible(), false, id);
    await guest.saveEvidence(world.evidenceDir, 'guest-local-data');
    await guest.during('POST', '/api/guest/scouting', () => rows.first().locator('.sync').click());
    await rows.nth(1).waitFor({ state: 'detached' });
    await guest.click('#btn-sync-all');
    await guest.$('#cache-empty-notice').waitFor();
    assert.equal((await entriesOf(world.actor('admin'), world)).length, before + 2);
    onlyGuestCalls(guest);
    assert.deepEqual(guest.calls.filter((call) => /^GET .*scouting$/.test(call)), [], "the team's entries aren't asked for");
  });

  step('guest: scouts a pit and a robot\'s driving', async () => {
    const guest = world.actor('guest');
    await guest.open('/guest/pit-scout');
    await guest.select('#team-select', String(world.red[0]));
    await guest.settle();
    for (const id of ['robotPhoto', 'pitNotes', 'hasAuto']) assert.equal(await guest.$(`#pit-scouting-form [name=${id}]`).count(), 0, `${id} is closed`);
    assert.equal(await guest.$('#pit-scouting-form input[type=file]').count(), 0);
    await guest.select('#pit-scouting-form [name=driveTrain]', 'swerve');
    await guest.fill('#pit-scouting-form [name=robotWeight]', 115);
    await guest.saveEvidence(world.evidenceDir, 'guest-pit');
    await guest.during('POST', '/api/guest/pit-scouting', async () => {
      await guest.click('#pit-submit');
      await confirmReview(guest);
    });
    await guest.settle();
    const [pit] = await entriesOf(world.actor('admin'), world, 'pit-scouting');
    assert.equal(pit.data.driveTrain, 'swerve');
    assert.equal(pit.data.robotWeight, 115);

    await guest.open('/guest/qual-scout');
    await guest.click('[data-scope=red]');
    await guest.select('#match-select', world.matches[0].matchKey);
    await guest.settle();
    assert.equal(await guest.$('[name=driveNotes]').count(), 0);
    await guest.saveEvidence(world.evidenceDir, 'guest-qual');
    await guest.during('POST', /qual-scouting|outbox/, async () => {
      await guest.click('#scout-submit');
      await confirmReview(guest);
    });
    await guest.settle();
    assert.equal((await entriesOf(world.actor('admin'), world, 'qual-scouting')).length, world.red.length);
    onlyGuestCalls(guest);
    await guest.open('/guest/graphs');
    assert.notEqual(guest.path(), '/guest/graphs', 'analysis is not part of this link');
    await guest.expecting(/^404 GET \/guest\//, async () => {
      for (const page of ['users', 'admin-settings']) assert.equal((await guest.open(`/guest/${page}`)).status(), 404, page);
    });
  });

  step('guest: an analytics link opens every analysis page', async () => {
    const admin = world.actor('admin');
    await admin.open('/users');
    links.analytics = await create(admin, { title: 'Alliance partner', role: 'ANALYTICS' });
    const guest = await openLink(world, 'guest-analyst', links.analytics);
    const { pages } = await admin.ok('GET', '/api/guest-links');
    for (const page of pages) {
      await guest.open(`/guest/${page}${page === 'team' ? `?team=${world.red[0]}` : ''}`);
      assert.equal(guest.path(), `/guest/${page}`);
      assert.equal(await guest.$('#guest-banner').count(), 1, page);
      const text = await guest.$('body').innerText();
      assert.doesNotMatch(text, /external-url-|wf_scout|wf_admin/, page);
    }
    await guest.saveEvidence(world.evidenceDir, 'guest-analysis');
    onlyGuestCalls(guest);
    await world.closeActor('guest-analyst');
  });

  step('guest: a QR-only link makes codes and uploads nothing', async () => {
    const admin = world.actor('admin');
    await admin.open('/admin-settings');
    await admin.click('#tab-guest-links');
    links.qr = await create(admin, { title: 'Codes only', qrOnly: true });
    await admin.saveEvidence(world.evidenceDir, 'admin-guest-links');
    const guest = await openLink(world, 'guest-qr', links.qr);
    await pickMatchAndTeam(guest, world.matches[0], world.red[0]);
    assert.equal(await guest.$('#scout-submit').isVisible(), false);
    await guest.click('#scout-gen-qr');
    await guest.$('#qr-modal, .qr-modal, .modal-backdrop.show').first().waitFor();
    assert.equal(guest.calls.filter((call) => call.startsWith('POST') && !call.endsWith('/open')).length, 0);
    await world.closeActor('guest-qr');
  });

  step('admin: turning a link off stops it, and its entries can be deleted', async () => {
    const admin = world.actor('admin');
    const guest = world.actor('guest');
    await guest.open('/guest/scout');
    await admin.open('/users');
    const row = `[data-id="${links.scout.id}"]`;
    admin.nextDialog('Volunteers');
    await admin.during('POST', /\/revoke$/, () => admin.click(`${row}[data-guest-link=revoke]`));
    await admin.settle();
    await pickMatchAndTeam(guest, world.matches[0], world.red[2 % world.red.length]);
    await guest.expecting(/^40[13] /, async () => {
      await guest.click('#scout-submit');
      await confirmReview(guest);
      await guest.$('.guest-banner-warning').waitFor();
    });
    await guest.saveEvidence(world.evidenceDir, 'guest-ended');
    await guest.select('#lang-select', 'es');
    await guest.$('#guest-banner').getByText('Salir').waitFor();
    // The forms still open from this device, so the waiting entries can be shown.
    await guest.expecting(/^403 (GET|POST) \/api\/guest\//, () => guest.open('/guest/scout'));
    await guest.$('h1').getByText('Dynamic scouting form').waitFor({ state: 'detached' });
    guest.nextDialog('');
    await guest.click('#guest-banner [data-guest-action=exit]');
    await guest.page.waitForURL((url) => url.pathname === '/guest');
    await guest.settle();
    await guest.saveEvidence(world.evidenceDir, 'guest-start');
    assert.deepEqual(await guest.page.evaluate((id) => Object.keys(localStorage).filter((key) => key.includes(id)), links.scout.id), [], 'nothing of the link is left');

    // Four matches, one pit and the red alliance's qualitative entries.
    admin.nextDialog(String(5 + world.red.length));
    await admin.during('DELETE', /\/entries$/, () => admin.click(`${row}[data-guest-link=delete-entries]`));
    await admin.settle();
    for (const kind of ['scouting', 'pit-scouting', 'qual-scouting']) assert.equal((await entriesOf(admin, world, kind)).length, 0, kind);
    await world.closeActor('guest');
  });
}
