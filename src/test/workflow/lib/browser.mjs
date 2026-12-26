/**
 * One signed-in person in a real browser. Everything a workflow does goes through the pages the app ships, or through
 * the app's own JavaScript client (window.Obsidianscout.request), so frontend and backend are always tested together.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, '../../../..');

export function loadPlaywright() {
  // Its own install first, then the one scripts/capture-doc-screenshots.js uses.
  for (const dir of [path.resolve(HERE, '..'), path.join(PROJECT_ROOT, 'scripts', '.doc-shots')]) {
    try { return createRequire(path.join(dir, 'package.json'))('playwright-core'); } catch { /* try the next one */ }
  }
  throw new Error('playwright-core is not installed. Run: npm ci --prefix src/test/workflow');
}

export async function launchBrowser() {
  const { chromium } = loadPlaywright();
  return chromium.launch({
    channel: process.env.WORKFLOW_BROWSER_CHANNEL || 'chrome',
    executablePath: process.env.WORKFLOW_BROWSER_PATH || undefined,
    headless: process.env.WORKFLOW_HEADED !== '1',
    slowMo: Number(process.env.WORKFLOW_SLOWMO || 0),
  });
}

const matches = (pattern, text) => (pattern instanceof RegExp ? pattern.test(text) : text.includes(pattern));

export class Actor {
  constructor(name, { baseUrl, account = null }) {
    Object.assign(this, { name, baseUrl, account });
    this.problems = [];
    this.toasts = [];
    this.expected = [];
    this.pending = new Set();
    this.externalHosts = new Set();
  }

  static async create(browser, name, options) {
    const actor = new Actor(name, options);
    const { context: contextOptions = {}, serviceWorkers = 'block', theme, language } = options;
    actor.context = await browser.newContext({
      baseURL: options.baseUrl, ignoreHTTPSErrors: true, serviceWorkers, acceptDownloads: true,
      viewport: { width: 1440, height: 900 }, ...contextOptions,
    });
    actor.context.setDefaultTimeout(15_000);
    actor.context.setDefaultNavigationTimeout(30_000);
    const ownHost = new URL(options.baseUrl).host;
    // The test must not depend on, or send anything to, other sites.
    await actor.context.route((url) => /^https?:$/.test(url.protocol) && url.host !== ownHost, (route) => {
      actor.externalHosts.add(new URL(route.request().url()).host);
      return route.abort('blockedbyclient');
    });
    await actor.context.exposeBinding('__workflowToast', (_source, toast) => { actor.toasts.push(toast); });
    await actor.context.addInitScript(({ theme: chosen, language: lang }) => {
      document.addEventListener('obsidianscout:toast', (event) => window.__workflowToast(event.detail));
      try {
        if (lang && !localStorage.getItem('obsidianscout:lang')) localStorage.setItem('obsidianscout:lang', lang);
        if (chosen && !localStorage.getItem('obsidian-theme')) localStorage.setItem('obsidian-theme', chosen);
      } catch { /* storage is unavailable on about:blank */ }
    }, { theme, language });
    actor.page = await actor.newPage();
    if (process.env.WORKFLOW_TRACE !== '0') {
      await actor.context.tracing.start({ snapshots: true });
      actor.tracing = true;
    }
    return actor;
  }

  async newPage() {
    const page = await this.context.newPage();
    page.on('pageerror', (error) => this.report('page error', `${error.message}\n${(error.stack || '').split('\n').slice(1, 4).join('\n')}`, page));
    page.on('response', (response) => {
      const status = response.status();
      if (status < 400) return;
      const url = new URL(response.url());
      this.report('http', `${status} ${response.request().method()} ${url.pathname}${url.search}`, page);
    });
    // Leaving a page abandons whatever it was still loading, and the browser doesn't always report that.
    let leaving = null;
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame() || !leaving) return;
      for (const request of this.pending) if (request !== leaving) this.pending.delete(request);
      leaving = null;
    });
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) leaving = request;
      if (request.resourceType() !== 'websocket') this.pending.add(request);
    });
    for (const event of ['requestfinished', 'requestfailed']) page.on(event, (request) => this.pending.delete(request));
    page.on('dialog', async (dialog) => {
      // The site asks with its own dialogs (js/components/dialogs.js), so a browser one is a mistake.
      this.report('dialog', `Unexpected ${dialog.type()}: ${dialog.message()}`, page);
      return dialog.dismiss().catch(() => {});
    });
    return page;
  }

  report(kind, detail, page) {
    const rule = this.expected.find((item) => matches(item.pattern, detail));
    if (rule) { rule.seen += 1; return; }
    let where = '';
    try { where = new URL(page.url()).pathname; } catch { /* about:blank */ }
    this.problems.push(`${this.name} on ${where}: ${kind}: ${detail}`);
  }

  /** Runs [action] while the listed failures (such as "403 GET /api/x") are the correct outcome, and checks they happened. */
  async expecting(patterns, action, { required = true } = {}) {
    const rules = [patterns].flat().map((pattern) => ({ pattern, seen: 0 }));
    this.expected.push(...rules);
    try {
      const result = await action();
      await this.settle();
      if (required) for (const rule of rules) assert.ok(rule.seen > 0, `${this.name}: expected ${rule.pattern} but it never happened`);
      return result;
    } finally {
      this.expected = this.expected.filter((rule) => !rules.includes(rule));
    }
  }

  takeProblems() { return this.problems.splice(0); }

  /** Waits until the page has had no request in flight for a moment. */
  async settle({ quietMs = 250, timeoutMs = 20_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let quietSince = Date.now();
    while (Date.now() - quietSince < quietMs) {
      if (this.pending.size) quietSince = Date.now();
      if (Date.now() > deadline) {
        const urls = [...this.pending].map((request) => request.url());
        throw new Error(`${this.name}: the page never went quiet; still loading ${urls.join(', ')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Polls [check] until it returns something truthy, and returns that. */
  async until(check, what, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${this.name}: waited ${timeoutMs / 1000}s for ${what}`);
  }

  async open(pathname, { settle = true } = {}) {
    await this.settle({ timeoutMs: 5000 }).catch(() => {});
    this.pending.clear();
    const response = await this.page.goto(pathname, { waitUntil: 'load' });
    if (settle) await this.settle();
    return response;
  }

  path() { return new URL(this.page.url()).pathname; }
  $(selector) { return this.page.locator(selector); }
  async click(selector) { await this.$(selector).first().click(); }
  async fill(selector, value) { await this.$(selector).first().fill(String(value)); }
  async select(selector, value) { await this.$(selector).first().selectOption(value); }

  /** Answers the next confirmation or prompt the page shows, once it does. Call it before the action that asks. */
  nextDialog(pattern, { accept = true, text } = {}) {
    const dialog = this.page.locator('dialog.app-dialog[open]:has([data-dialog-accept])');
    const answer = async () => {
      await dialog.waitFor();
      const message = await dialog.innerText();
      if (!matches(pattern, message)) this.report('dialog', `Expected ${pattern}, got: ${message}`, this.page);
      if (text !== undefined) await dialog.locator('.app-dialog-input').fill(text);
      await dialog.locator(accept ? '[data-dialog-accept]' : '[data-dialog-cancel]').click();
    };
    answer().catch((error) => this.report('dialog', `No dialog to answer with ${pattern}: ${error.message}`, this.page));
  }

  /** Runs [action], then returns the response of the matching API call the page made because of it. */
  async during(method, pathPattern, action, { status } = {}) {
    const [response] = await Promise.all([
      this.page.waitForResponse((candidate) => matches(method instanceof RegExp ? method : new RegExp(`^${method}$`), candidate.request().method())
        && matches(pathPattern, new URL(candidate.url()).pathname), { timeout: 20_000 }),
      action(),
    ]);
    const wanted = [status ?? [200, 201, 202, 204, 304]].flat();
    if (!wanted.includes(response.status())) {
      throw new Error(`${this.name}: ${method} ${new URL(response.url()).pathname} answered ${response.status()}: ${(await response.text().catch(() => '')).slice(0, 500)}`);
    }
    return response;
  }

  async waitToast(pattern, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const index = this.toasts.findIndex((toast) => matches(pattern, toast.message));
      if (index >= 0) return this.toasts.splice(0, index + 1).at(-1);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${this.name}: no message matching ${pattern}. Seen: ${JSON.stringify(this.toasts)}`);
  }

  /**
   * Calls the API with the app's own client (session cookie, CSRF token, error handling). Never throws on an HTTP error.
   * Reads get a unique address: the client answers a failed read from its cache, and tests need the server's answer.
   */
  async api(method, pathname, json) {
    if (method === 'GET') pathname += `${pathname.includes('?') ? '&' : '?'}workflow=${this.reads = (this.reads || 0) + 1}`;
    return this.page.evaluate(async ({ method: verb, pathname: url, json: body }) => {
      try {
        const options = { method: verb, noCache: true, forceRefresh: true };
        if (body !== undefined) options.json = body;
        return { status: 200, data: await window.Obsidianscout.request(url, options) };
      } catch (error) {
        return { status: error.status || 0, error: error.message, data: error.data };
      }
    }, { method, pathname, json });
  }

  async ok(method, pathname, json) {
    const result = await this.api(method, pathname, json);
    assert.equal(result.status, 200, `${this.name}: ${method} ${pathname} failed: ${result.status} ${result.error}`);
    return result.data;
  }

  /** The API must refuse this call with [status]: hiding a button is not access control. */
  async refused(status, method, pathname, json) {
    const wanted = [status].flat();
    const result = await this.expecting(new RegExp(`^(${wanted.join('|')}) ${method} `), () => this.api(method, pathname, json), { required: false });
    assert.ok(wanted.includes(result.status), `${this.name}: ${method} ${pathname} should be refused with ${wanted.join('/')}, got ${result.status} ${result.error || JSON.stringify(result.data)}`);
    return result;
  }

  async saveEvidence(dir, label) {
    fs.mkdirSync(dir, { recursive: true });
    const base = path.join(dir, `${label}-${this.name}`.replace(/[^\w.-]+/g, '_').slice(0, 110));
    await this.page.screenshot({ path: `${base}.png`, fullPage: true, timeout: 10_000 }).catch(() => {});
    return `${base}.png`;
  }

  async close(traceFile) {
    if (this.tracing) await this.context.tracing.stop(traceFile ? { path: traceFile } : {}).catch(() => {});
    await this.context.close().catch(() => {});
  }
}
