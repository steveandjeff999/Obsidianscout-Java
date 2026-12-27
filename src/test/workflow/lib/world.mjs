/** Everything the workflows of one configuration share: the server, the people, and the event they are scouting. */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Actor, launchBrowser } from './browser.mjs';
import { TestServer } from './server.mjs';

const PASSKEY_DISMISSED = 'obsidianscout_passkey_prompt_dismissed';

export class World {
  constructor(name, configuration, { jar, workDir }) {
    this.name = name;
    this.configuration = configuration;
    this.program = configuration.program;
    this.isFtc = this.program === 'FTC';
    this.isPhone = Boolean(configuration.context.isMobile);
    this.workDir = workDir;
    this.evidenceDir = path.join(workDir, 'evidence');
    this.server = new TestServer({ jar, dir: path.join(workDir, 'server'), config: configuration.config, https: configuration.https });
    this.actors = new Map();
    this.accounts = {};

    this.team = 9101;
    this.partnerTeam = 9201;
    this.outsiderTeam = 9301;
    const perAlliance = this.isFtc ? 2 : 3;
    this.red = [9101, 9102, 9103].slice(0, perAlliance);
    this.blue = [9104, 9105, 9106].slice(0, perAlliance);
    this.teams = [...this.red, ...this.blue];
    this.event = { code: 'wftest', key: '2026wftest', name: 'Workflow Regional', year: 2026 };
    this.matches = [];
  }

  async start() {
    await this.server.start();
    this.browser = await launchBrowser();
    this.accounts.superadmin = this.server.superadmin;
  }

  newPassword() { return `Wf-${crypto.randomBytes(9).toString('base64url')}-7q`; }

  account(name, role, { team = this.team, customPages } = {}) {
    const account = { username: `wf_${name}`, teamNumber: team, program: this.program, role, password: this.newPassword(), customPages };
    this.accounts[name] = account;
    return account;
  }

  /**
   * A fresh browser profile. [ip] makes the server see the visitor as coming from that public address. It does so the way
   * an outside proxy would, on the plain port: the built-in HTTPS proxy rightly ignores an address the visitor claims.
   */
  async visitor(name, { ip, context = {}, ...rest } = {}) {
    const { configuration } = this;
    const headers = ip ? { extraHTTPHeaders: { 'X-Forwarded-For': ip } } : {};
    const actor = await Actor.create(this.browser, name, {
      baseUrl: ip ? this.server.httpUrl : this.server.baseUrl, theme: configuration.theme, language: configuration.language,
      serviceWorkers: configuration.serviceWorkers || 'block',
      context: { ...configuration.context, ...headers, ...context }, ...rest,
    });
    this.actors.set(name, actor);
    return actor;
  }

  /** Signs in through the login page in a new browser profile. */
  async signIn(name, options = {}) {
    const account = options.account || this.accounts[name];
    assert.ok(account, `no account called ${name}`);
    const actor = await this.visitor(options.as || name, options);
    actor.account = account;
    await this.submitLogin(actor, account);
    await actor.page.waitForURL((url) => url.pathname === '/dashboard', { timeout: 20_000 });
    await actor.settle();
    const { user, termsAccepted } = await actor.ok('GET', '/api/auth/me');
    if (!termsAccepted) await this.acceptTerms(actor);
    assert.equal(user.username, account.username);
    assert.equal(user.teamNumber, account.teamNumber);
    if (account.role) assert.equal(user.role, account.role);
    account.userId = user.userId;
    if (!this.smoothNavigationSet && user.role === 'SUPERADMIN') {
      this.smoothNavigationSet = true;
      await actor.ok('PUT', '/api/admin/feature-flags/soft_navigation', { state: this.configuration.smoothNavigation ? 'on' : 'off', teams: [], percent: 0 });
    }
    return actor;
  }

  /** Accounts that didn't sign up themselves are asked to accept the terms on their first page. */
  async acceptTerms(actor) {
    await actor.$('#terms-gate').waitFor();
    await actor.page.keyboard.press('Escape');
    await actor.page.keyboard.press('Escape');
    // A second Escape closes the dialog for a moment before it opens itself again.
    await actor.page.waitForTimeout(300);
    assert.ok(await actor.$('#terms-gate').isVisible(), 'the terms cannot be skipped');
    await actor.fill('#terms-gate-birth-date', '2010-05-17');
    await actor.$('#terms-gate-agree').check();
    // The date is read back first, and can still be changed.
    await actor.click('#terms-gate-accept');
    await actor.click('dialog[data-kind=confirm] .btn.secondary');
    await actor.$('dialog[data-kind=confirm]').waitFor({ state: 'detached' });
    await actor.click('#terms-gate-accept');
    await actor.during('POST', '/api/auth/terms/accept', () => actor.click('dialog[data-kind=confirm] [data-dialog-accept]'));
    await actor.$('#terms-gate').waitFor({ state: 'detached' });
    await actor.open('/dashboard');
    assert.equal((await actor.ok('GET', '/api/auth/me')).termsAccepted, true);
    assert.equal(await actor.$('#terms-gate').count(), 0, 'the terms do not come back');
  }

  async submitLogin(actor, account, { status = 200, path: loginPath = '/login' } = {}) {
    await actor.open(loginPath);
    await actor.page.evaluate((key) => localStorage.setItem(key, 'true'), PASSKEY_DISMISSED);
    await actor.fill('#username', account.username);
    await actor.fill('#teamNumber', account.teamNumber);
    await actor.select('#login-program', account.program);
    await actor.fill('#password', account.password);
    return actor.during('POST', '/api/auth/login', () => actor.click('#login-submit'), { status });
  }

  actor(name) {
    const actor = this.actors.get(name);
    assert.ok(actor, `${name} is not signed in (an earlier step failed)`);
    return actor;
  }

  async closeActor(name) {
    const actor = this.actors.get(name);
    this.actors.delete(name);
    if (!actor) return;
    this.leftovers = [...(this.leftovers || []), ...actor.takeProblems()];
    await actor.close();
  }

  /** Browser errors, failed requests and surprise dialogs from every open browser since the last call. */
  takeProblems() {
    const problems = [...(this.leftovers || []), ...[...this.actors.values()].flatMap((actor) => actor.takeProblems())];
    this.leftovers = [];
    return problems;
  }

  async saveEvidence(label) {
    await Promise.all([...this.actors.values()].map((actor) => actor.saveEvidence(this.evidenceDir, label)));
  }

  /** Lines the server logged as errors, without the ones caused by a browser leaving a page mid-request. */
  serverErrors() {
    const clientLeft = /ClosedByteChannelException|Cannot write to channel|Broken pipe|connection was aborted|Connection reset/i;
    // There is no internet in the test, so the server can't fetch SeaweedFS and uses its local folder, as it should.
    const noInternet = this.configuration.config.blob_storage?.enabled ? /Installing SeaweedFS failed/ : /^$/;
    return this.server.output.split(/\r?\n/).filter((line) => /^\S+\s+ERROR\b|\[UncaughtException\]|OutOfMemoryError/.test(line)
      && !clientLeft.test(line) && !noInternet.test(line));
  }

  async close({ failed = false } = {}) {
    for (const [name, actor] of this.actors) {
      if (failed) fs.mkdirSync(this.evidenceDir, { recursive: true });
      await actor.close(failed ? path.join(this.evidenceDir, `trace-${name}.zip`) : undefined);
    }
    this.actors.clear();
    await this.browser?.close().catch(() => {});
    await this.server.stop();
  }
}
