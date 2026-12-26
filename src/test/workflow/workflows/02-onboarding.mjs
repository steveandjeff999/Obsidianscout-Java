import assert from 'node:assert/strict';

async function register(world, actor, account, { status = 200 } = {}) {
  await actor.open('/login?mode=register');
  await actor.page.evaluate(() => localStorage.setItem('obsidianscout_passkey_prompt_dismissed', 'true'));
  await actor.fill('#reg-username', account.username);
  if (account.email !== '') await actor.fill('#reg-email', `${account.username}.${account.teamNumber}@example.com`);
  await actor.fill('#reg-team', account.teamNumber);
  await actor.select('#reg-program', account.program);
  await actor.fill('#reg-password', account.password);
  await actor.fill('#reg-confirm', account.password);
  await actor.select('#reg-role', account.role);
  assert.equal(await actor.$('#reg-admin-code').isVisible(), true);
  if (account.adminCode) await actor.fill('#reg-admin-code', account.adminCode);
  await actor.select('#reg-age', '16');
  await actor.$('#reg-terms').check();
  const response = await actor.during('POST', '/api/auth/register', () => actor.click('#register-submit'), { status });
  const sent = response.request().postDataJSON();
  assert.deepEqual(Object.keys(sent).filter((key) => /age/i.test(key)), [], 'the age is never sent');
  assert.ok(!Object.values(sent).includes(16) && !Object.values(sent).includes('16'));
  return response;
}

async function arrive(world, actor, account) {
  await actor.page.waitForURL((url) => url.pathname === '/dashboard');
  await actor.settle();
  actor.account = account;
  const { user, termsAccepted } = await actor.ok('GET', '/api/auth/me');
  assert.equal(termsAccepted, true, 'signing up accepts the terms');
  assert.equal(user.role, account.role);
  account.userId = user.userId;
}

async function addMatch(world, admin, number) {
  await admin.click('#add-match-btn');
  await admin.select('#match-event-key', world.event.key);
  await admin.select('#match-comp-level', 'qm');
  await admin.fill('#match-number', number);
  await admin.fill('#match-scheduled-time', `2026-03-06T${String(9 + number).padStart(2, '0')}:00`);
  for (const [index, team] of world.red.entries()) await admin.fill(`#match-red-team-${index + 1}`, team);
  for (const [index, team] of world.blue.entries()) await admin.fill(`#match-blue-team-${index + 1}`, team);
  await admin.during('POST', '/api/matches', () => admin.click('#match-form [type=submit]'));
  await admin.settle();
}

async function createUser(admin, account) {
  await admin.fill('#user-username', account.username);
  await admin.fill('#user-email', `${account.username}@example.com`);
  if (await admin.$('#user-team').isVisible() && await admin.$('#user-team').isEditable()) await admin.fill('#user-team', account.teamNumber);
  if (await admin.$('#user-program').isVisible() && await admin.$('#user-program').isEnabled()) await admin.select('#user-program', account.program);
  await admin.fill('#user-password', account.password);
  await admin.select('#user-role', account.role);
  if (account.role === 'CUSTOM') {
    await admin.click('#user-pages-field [data-pages-preset=NONE]');
    for (const page of account.customPages) await admin.$(`#user-pages-field input[value="${page}"]`).check();
  }
  const response = await admin.during('POST', '/api/admin/users', () => admin.click('#user-form [type=submit]'));
  await admin.settle();
  return response.json();
}

export default function onboardingWorkflows(world, step) {
  step('superadmin: signs in with the password from the server config', async () => {
    const superadmin = await world.signIn('superadmin');
    // Site admins have no team event of their own to set up.
    await superadmin.$('.btn-wizard-cancel').first().waitFor();
    await superadmin.during('POST', '/api/settings/dismiss-wizard', () => superadmin.click('.btn-wizard-cancel'));
    assert.equal((await superadmin.ok('GET', '/api/auth/me')).user.role, 'SUPERADMIN');
  }, { critical: true });

  step('visitor: someone under 13 cannot sign up', async () => {
    const child = await world.visitor('child');
    const calls = [];
    child.page.on('request', (request) => { if (request.method() === 'POST') calls.push(request.url()); });
    await child.open('/login?mode=register');
    await child.fill('#reg-username', 'kid');
    await child.fill('#reg-team', world.team);
    await child.fill('#reg-password', 'Password123!');
    await child.fill('#reg-confirm', 'Password123!');
    await child.select('#reg-age', '12');
    await child.$('#reg-terms').check();
    await child.click('#register-submit');
    await child.$('#register-age-notice').waitFor();
    assert.equal(await child.$('#register-form').isVisible(), true);
    await child.select('#reg-age', '16');
    await child.click('#register-submit');
    assert.equal(await child.$('#register-age-notice').isVisible(), true, 'another age does not get past the block');
    assert.deepEqual(calls.filter((url) => url.includes('/api/auth/')), []);

    // A superadmin's code lifts it.
    const { code } = await world.actor('superadmin').ok('POST', '/api/admin/reactivation-codes', {});
    await child.fill('#age-block-code-signup', code);
    await child.during('POST', '/api/auth/reactivate', () => child.click('.age-block-row button'));
    await child.$('#register-age-notice').waitFor({ state: 'hidden' });
    assert.equal(await child.$('#register-age-help').isVisible(), false);
    await world.closeActor('child');
  });

  step('admin: creates the first account of a new team', async () => {
    const admin = await world.visitor('admin');
    const account = world.account('admin', 'ADMIN');
    await register(world, admin, account);
    await arrive(world, admin, account);
  }, { critical: true });

  step('admin: the setup wizard saves the season and event', async () => {
    const admin = world.actor('admin');
    await admin.$('.btn-wizard-next').waitFor();
    await admin.click('.btn-wizard-next');
    await admin.fill('#wizard-year', world.event.year);
    await admin.fill('#wizard-event-code', world.event.code);
    await admin.fill('#wizard-timezone', world.configuration.context.timezoneId);
    await admin.click('.btn-wizard-next');
    await admin.click('.btn-wizard-next');
    const reloaded = admin.page.waitForEvent('load', { timeout: 30_000 }); // the page reloads itself after the first sync
    await admin.during('PUT', '/api/settings', () => admin.click('.btn-wizard-next'));
    await admin.$('#setup-wizard-backdrop').waitFor({ state: 'detached' });
    await reloaded;
    await admin.settle();
    const { settings } = await admin.ok('GET', '/api/settings');
    assert.equal(settings.eventKey, world.event.key);
    assert.equal(settings.setupWizardCompleted, true);
    await admin.open('/dashboard');
    await admin.page.waitForTimeout(800);
    assert.equal(await admin.$('#setup-wizard-backdrop').count(), 0, 'the wizard does not come back');
  }, { critical: true });

  step('admin: adds the event, its teams and a match schedule by hand', async () => {
    const admin = world.actor('admin');
    await admin.open('/events');
    await admin.click('#add-event-btn');
    await admin.fill('#event-key', world.event.key);
    await admin.fill('#event-name', world.event.name);
    await admin.fill('#event-year', world.event.year);
    await admin.fill('#event-start-date', '2026-03-05');
    await admin.fill('#event-end-date', '2026-03-08');
    await admin.select('#event-timezone', 'America/Chicago');
    await admin.during('POST', '/api/events', () => admin.click('#event-form [type=submit]'));
    await admin.settle();
    assert.match(await admin.$('#events-table').innerText(), new RegExp(world.event.name));

    await admin.open('/teams');
    for (const team of world.teams) {
      await admin.click('#add-team-btn');
      await admin.select('#team-event-key', world.event.key);
      await admin.fill('#team-number', team);
      await admin.fill('#team-name', `Workflow Robotics ${team}`);
      await admin.during('POST', '/api/teams', () => admin.click('#team-form [type=submit]'));
      await admin.settle();
    }
    const teams = await admin.ok('GET', `/api/teams?eventKey=${world.event.key}`);
    assert.deepEqual(teams.map((team) => team.teamNumber).sort(), world.teams);

    await admin.open('/matches');
    for (const number of [1, 2, 3]) await addMatch(world, admin, number);
    world.matches = (await admin.ok('GET', `/api/matches?eventKey=${world.event.key}`)).sort((a, b) => a.matchNumber - b.matchNumber);
    assert.deepEqual(world.matches.map((match) => match.matchNumber), [1, 2, 3]);
    assert.ok(world.matches.every((match) => match.compLevel === 'qm'));
  }, { critical: true });

  step('admin: edits and deletes a match', async () => {
    const admin = world.actor('admin');
    await addMatch(world, admin, 4);
    await admin.open('/matches');
    const added = (await admin.ok('GET', `/api/matches?eventKey=${world.event.key}`)).find((match) => match.matchNumber === 4);
    assert.ok(added);
    admin.nextDialog(/./);
    await admin.during('DELETE', '/api/matches', () => admin.click(`#matches-table [data-action=delete][data-key="${added.matchKey}"]`));
    await admin.settle();
    assert.equal((await admin.ok('GET', `/api/matches?eventKey=${world.event.key}`)).length, 3);
  });

  if (world.configuration.program === 'FTC') {
    step('admin: the match form accepts two teams per alliance', async () => {
      const admin = world.actor('admin');
      await admin.open('/matches');
      await admin.click('#add-match-btn');
      const required = await admin.page.evaluate(() => ['match-red-team-3', 'match-blue-team-3'].filter((id) => document.getElementById(id).required));
      assert.deepEqual(required, []);
    });
  }

  step('admin: imports a pasted schedule after checking it', async () => {
    const admin = world.actor('admin');
    await admin.open('/matches');
    await admin.click('#import-schedule-btn');
    await admin.fill('#si-text', [5, 6].map((number) => [`Qualification ${number}`, `3/6/2026 ${number + 9}:00 AM`, ...world.red, ...world.blue].join('\t')).join('\n'));
    await admin.during('POST', '/api/matches/import/parse-text', () => admin.click('#si-read'));
    await admin.settle();
    await admin.during('POST', '/api/matches/import/commit', () => admin.click('#si-save'));
    await admin.settle();
    const matches = await admin.ok('GET', `/api/matches?eventKey=${world.event.key}`);
    assert.deepEqual(matches.map((match) => match.matchNumber).sort(), [1, 2, 3, 5, 6]);
  });

  step('admin: creates scout, analytics and custom accounts', async () => {
    const admin = world.actor('admin');
    await admin.open('/users');
    world.account('scout', 'SCOUT');
    world.account('analytics', 'ANALYTICS');
    world.account('custom', 'CUSTOM', { customPages: ['scout', 'graphs', 'teams'] });
    for (const name of ['scout', 'analytics', 'custom']) {
      const created = await createUser(admin, world.accounts[name]);
      assert.equal(created.role, world.accounts[name].role);
    }
    const users = await admin.ok('GET', '/api/admin/users?limit=50');
    assert.deepEqual(users.map((user) => user.username).sort(), ['wf_admin', 'wf_analytics', 'wf_custom', 'wf_scout']);
    assert.ok(!(await admin.$('#user-role option').evaluateAll((options) => options.map((option) => option.value))).includes('SUPERADMIN')
      || (await admin.refused(403, 'POST', '/api/admin/users', { username: 'wf_sneaky', teamNumber: world.team, program: world.program, password: world.newPassword(), role: 'SUPERADMIN' })),
    'a team admin cannot make a superadmin');
  }, { critical: true });

  step('superadmin: creates a second superadmin and an account on another team', async () => {
    const superadmin = world.actor('superadmin');
    await superadmin.open('/users');
    world.account('superadmin2', 'SUPERADMIN', { team: 1 });
    world.account('outsider', 'ADMIN', { team: world.outsiderTeam });
    for (const name of ['superadmin2', 'outsider']) await createUser(superadmin, world.accounts[name]);
  });

  step('partner: a second team signs up on its own', async () => {
    const partner = await world.visitor('partner');
    const account = world.account('partner', 'ADMIN', { team: world.partnerTeam });
    account.email = ''; // an email address is optional
    await register(world, partner, account);
    await arrive(world, partner, account);
    await partner.$('.btn-wizard-cancel').first().waitFor();
    await partner.during('POST', '/api/settings/dismiss-wizard', () => partner.click('.btn-wizard-cancel'));
  }, { critical: true });

  step('everyone: each account type signs in through the login page', async () => {
    for (const name of ['scout', 'analytics', 'custom']) await world.signIn(name);
  }, { critical: true });

  step('admin: another admin needs an approval code to sign up', async () => {
    const admin = world.actor('admin');
    const second = await world.visitor('second-admin');
    const account = world.account('second-admin', 'ADMIN');
    await second.expecting(/^400 POST \/api\/auth\/register/, () => register(world, second, account, { status: 400 }));
    await admin.open('/users');
    await admin.select('#admin-code-role', 'ADMIN');
    await admin.during('POST', '/api/admin/admin-approval-codes', () => admin.click('#admin-code-create'));
    await admin.$('#admin-code-result').waitFor();
    account.adminCode = await admin.$('#admin-code-value').innerText();
    assert.match(account.adminCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/);
    await register(world, second, account);
    await arrive(world, second, account);
    await world.closeActor('second-admin');
  });

  step('admin: registration rules decide who can join', async () => {
    const admin = world.actor('admin');
    await admin.open('/admin-settings');
    await admin.click('#tab-permissions');
    await admin.$('.self-register-role[value=ADMIN]').uncheck();
    await admin.during('PUT', '/api/settings', () => admin.click('#permissions-save'));
    const joiner = await world.visitor('joiner');
    const wanted = world.account('joiner', 'ADMIN');
    await joiner.expecting(/^403 POST \/api\/auth\/register/, () => register(world, joiner, wanted, { status: 403 }));
    wanted.role = 'SCOUT';
    await joiner.expecting(/^400 POST \/api\/auth\/register/, () => register(world, joiner, wanted, { status: 400 }));
    wanted.adminCode = (await admin.ok('POST', '/api/admin/admin-approval-codes', { role: 'SCOUT' })).code;
    await register(world, joiner, wanted);
    await arrive(world, joiner, wanted);
    await world.closeActor('joiner');

    await admin.$('#settings-lock-registration').check();
    await admin.during('PUT', '/api/settings', () => admin.click('#permissions-save'));
    const late = await world.visitor('late');
    await late.expecting(/^403 POST \/api\/auth\/register/, () => register(world, late, world.account('late', 'SCOUT'), { status: 403 }));
    await world.closeActor('late');
  });
}
