import assert from 'node:assert/strict';
import { Mailbox } from '../lib/mailbox.mjs';

/** Creates an account through the admin's own client, for steps that are about what the person does with it. */
async function newMember(world, name, role = 'SCOUT') {
  const admin = world.actor('admin');
  await admin.open('/dashboard');
  const account = world.account(name, role);
  account.email = `${account.username}@example.com`;
  await admin.ok('POST', '/api/admin/users', { username: account.username, teamNumber: account.teamNumber, program: account.program, password: account.password, role, email: account.email, ageConfirmed: true });
  return account;
}

async function cannotSignIn(world, account, name) {
  const visitor = await world.visitor(name);
  await visitor.expecting(/^401 POST \/api\/auth\/login/, () => world.submitLogin(visitor, account, { status: 401 }));
  assert.equal(visitor.path(), '/login');
  await world.closeActor(name);
}

export default function accountWorkflows(world, step) {
  step('member: changes their password', async () => {
    const account = await newMember(world, 'member');
    const member = await world.signIn('member');
    const old = { ...account };
    account.password = world.newPassword();
    await member.open('/config');
    await member.fill('#personal-password', account.password);
    await member.fill('#personal-confirm-password', account.password);
    await member.during('PUT', '/api/user', () => member.click('#personal-save-password'));
    await cannotSignIn(world, old, 'old-password');
    await world.closeActor('member');
    await world.signIn('member');
  });

  step('member: signs a lost device out', async () => {
    const member = world.actor('member');
    const lost = await world.signIn('member', { as: 'lost-device' });
    await member.open('/config');
    await member.$('#personal-sessions-list [data-is-current=false]').first().waitFor();
    // Older sign-ins of this account are listed too; sign all of them out.
    while (await member.$('#personal-sessions-list [data-is-current=false]').count()) {
      member.nextDialog(/./);
      await member.during('DELETE', /^\/api\/user\/sessions\//, () => member.click('#personal-sessions-list [data-is-current=false]'));
      await member.settle();
    }
    await lost.expecting(/^401 /, async () => {
      await lost.open('/dashboard', { settle: false });
      await lost.until(() => lost.path() !== '/dashboard', 'being signed out');
    }, { required: false });
    await world.closeActor('lost-device');
    await member.ok('GET', '/api/auth/me');
  });

  step('member: can still export their data after changing a setting', async () => {
    const member = world.actor('member');
    await member.open('/dashboard');
    await member.open('/config');
    assert.equal(await member.$('#personal-export-card').isVisible(), true);
    await member.during('PUT', '/api/user', () => member.select('#personal-non-scouting-tools-pref', 'enabled'));
    await member.settle();
    await member.open('/config');
    assert.equal(await member.$('#personal-export-card').isVisible(), true);
  });

  step('member: asks for a copy of their data', async () => {
    const member = world.actor('member');
    await member.open('/dashboard');
    await member.open('/config');
    await member.during('POST', '/api/user/export', () => member.click('#personal-export-data'));
    const job = await member.until(async () => {
      const status = await member.ok('GET', '/api/user/export/status');
      return ['ready', 'done', 'completed'].includes(status.status) && status;
    }, 'the export', 60_000);
    const url = job.downloadUrl || `/api/user/export/${job.id || job.jobId}/download`;
    const head = await member.page.evaluate(async (address) => {
      const reply = await fetch(address);
      return { status: reply.status, magic: String.fromCharCode(...new Uint8Array(await reply.arrayBuffer()).slice(0, 2)) };
    }, url);
    assert.deepEqual(head, { status: 200, magic: 'PK' });
    const scout = world.actor('scout');
    await scout.open('/dashboard');
    await scout.expecting(/^40[34] GET \/api\/user\/export/, async () => {
      const status = await scout.page.evaluate(async (address) => { const reply = await fetch(address); await reply.arrayBuffer(); return reply.status; }, url);
      assert.notEqual(status, 200, 'nobody else can download it');
    });
  });

  step('visitor: resets a forgotten password from the email link', async () => {
    const superadmin = world.actor('superadmin');
    const account = world.accounts.member;
    world.mailbox = await new Mailbox().start();
    try {
      await superadmin.open('/admin-settings');
      await superadmin.click('#tab-email');
      await superadmin.fill('#settings-email-host', '127.0.0.1');
      await superadmin.fill('#settings-email-port', world.mailbox.port);
      await superadmin.fill('#settings-email-from', 'obsidian@example.com');
      await superadmin.select('#settings-email-encryption', 'NONE');
      await superadmin.during(/^(PUT|POST)$/, '/api/admin/email-settings', () => superadmin.click('#settings-email-save'));

      // An admin is emailed about a reported message, but not when it is their own.
      const [admin, scout] = [world.actor('admin'), world.actor('scout')];
      const adminEmail = (await admin.ok('GET', '/api/auth/me')).user.email;
      assert.ok(adminEmail);
      const [groupName] = await admin.ok('GET', '/api/chat/groups');
      const own = await admin.ok('POST', '/api/chat/messages', { groupName, content: 'From the admin' });
      await scout.ok('POST', `/api/chat/messages/${own.id}/report`, { reason: 'spam' });
      const other = await world.actor('member').ok('POST', '/api/chat/messages', { groupName, content: 'From a member' });
      await scout.ok('POST', `/api/chat/messages/${other.id}/report`, { reason: 'safety' });
      const alert = await admin.until(() => world.mailbox.latest(adminEmail), 'the report email');
      assert.match(alert, /Someone may be unsafe/);
      assert.ok(alert.includes(`${world.server.baseUrl}/chat?reports=1`) && !alert.includes('From a member'), alert);
      assert.equal(world.mailbox.messages.filter((item) => item.to === adminEmail).length, 1);

      const forgetful = await world.visitor('forgetful');
      await forgetful.open('/login');
      await forgetful.click('#forgot-password-link');
      await forgetful.fill('#forgot-email', account.email);
      await forgetful.during('POST', '/api/auth/forgot-password', () => forgetful.click('#forgot-submit'));
      const mail = await forgetful.until(() => world.mailbox.latest(account.email), 'the email');
      const link = mail.match(/https?:\/\/[^\s"'<>]*reset-password[^\s"'<>]*/)[0].replaceAll('&amp;', '&');
      assert.equal(new URL(link).origin, world.server.baseUrl);
      const old = { ...account };
      account.password = world.newPassword();
      await forgetful.open(link);
      await forgetful.$('#reset-form-panel').waitFor();
      if (await forgetful.$('#reset-account-select').isVisible()) await forgetful.select('#reset-account-select', world.actor('member').account.userId);
      await forgetful.fill('#new-password', account.password);
      await forgetful.fill('#confirm-password', account.password);
      // The new password signs the account out everywhere, which its open pages notice.
      await world.actor('member').expecting(/^401 GET \/api\//, async () => {
        await forgetful.during('POST', '/api/auth/reset-password', () => forgetful.click('#reset-submit'));
        await forgetful.settle();
      }, { required: false });
      await forgetful.refused(400, 'POST', '/api/auth/reset-password', { token: new URL(link).searchParams.get('token'), userId: account.userId, newPassword: world.newPassword() });
      await world.closeActor('forgetful');
      await world.closeActor('member');
      await cannotSignIn(world, old, 'old-password');
      await world.signIn('member');
    } finally {
      await world.mailbox.stop();
    }
  });

  step('member: signs out and is asked to sign in again', async () => {
    const member = world.actor('member');
    await member.open('/dashboard');
    await member.during('POST', '/api/auth/logout', () => member.$('[data-action=logout]').first().dispatchEvent('click'));
    await member.expecting(/^401 /, async () => {
      await member.open('/scout', { settle: false });
      await member.until(() => member.path() === '/login', 'being asked to sign in');
      assert.equal(new URL(member.page.url()).searchParams.get('next'), '/scout');
    }, { required: false });
    await world.closeActor('member');
  });

  step('member: deletes their account, and what they scouted stays', async () => {
    const account = await newMember(world, 'leaver');
    const leaver = await world.signIn('leaver');
    const match = (await leaver.ok('GET', `/api/matches?eventKey=${world.event.key}`)).find((item) => item.matchNumber === 5);
    await leaver.open('/scout');
    const entry = await leaver.ok('POST', '/api/scouting', { data: {
      eventKey: world.event.key, matchKey: match.matchKey, matchNumber: match.matchNumber, targetTeamNumber: world.red[0], autoScore: 2, teleopCycles: 2, endgame: 'Park', postNotes: 'still here',
    } });
    await leaver.open('/config');
    leaver.nextDialog(/./);
    await leaver.during('DELETE', '/api/user', () => leaver.click('#personal-delete-account'));
    await world.closeActor('leaver');
    await cannotSignIn(world, account, 'deleted-account');
    const admin = world.actor('admin');
    const kept = (await admin.ok('GET', `/api/scouting?eventKey=${world.event.key}`)).find((item) => item.id === entry.id);
    assert.equal(kept?.data.postNotes, 'still here');
    await admin.ok('DELETE', `/api/scouting/${entry.id}`);
  });
}
