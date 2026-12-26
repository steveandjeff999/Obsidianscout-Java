import assert from 'node:assert/strict';

const PUBLIC_PAGES = ['/', '/docs', '/public-data', '/contact', '/terms', '/privacy', '/login'];

export default function visitorWorkflows(world, step) {
  step('visitor: public pages open without an account', async () => {
    const visitor = await world.visitor('visitor');
    for (const page of PUBLIC_PAGES) {
      // Pages ask who is signed in; "nobody" is a 401.
      await visitor.expecting(/^401 GET \/api\//, async () => {
        const response = await visitor.open(page);
        assert.equal(response.status(), 200, page);
        await visitor.until(() => visitor.path() === page, `${page} to stay open`);
      }, { required: false });
      const text = await visitor.page.locator('body').innerText();
      assert.ok(text.trim().length > 80, `${page} is blank`);
    }
    const { language } = world.configuration;
    const wrong = await visitor.page.evaluate(async (lang) => {
      const words = await (await fetch(`/i18n/${lang}.json`)).json();
      const texts = [...document.querySelectorAll('[data-i18n]')].filter((item) => item.checkVisibility() && words[item.dataset.i18n]);
      return texts.length ? texts.filter((item) => item.textContent.trim() !== words[item.dataset.i18n].trim()).map((item) => item.dataset.i18n) : ['no texts'];
    }, language);
    assert.deepEqual(wrong, [], 'the page is in the chosen language');
  });

  step('visitor: old addresses lead to the landing page', async () => {
    const visitor = world.actor('visitor');
    for (const old of ['/about', '/demo', '/about.html', '/demo.html']) {
      const response = await visitor.page.request.get(old, { maxRedirects: 0 });
      assert.equal(response.status(), 301, old);
      assert.equal(response.headers().location, '/', old);
    }
    await visitor.expecting(/^401 GET \/api\//, async () => {
      await visitor.open('/about');
      await visitor.until(() => visitor.path() === '/', '/about to show the landing page');
    }, { required: false });
    const sitemap = await (await visitor.page.request.get('/sitemap.xml')).text();
    assert.match(sitemap, /\/docs</);
    assert.doesNotMatch(sitemap, /\/(about|demo)</);
  });

  if (world.configuration.language !== 'en') {
    step('visitor: the page says which language it is in', async () => {
      assert.equal(await world.actor('visitor').page.evaluate(() => document.documentElement.lang), world.configuration.language);
    });
  }

  step('visitor: responses carry the security headers', async () => {
    const visitor = world.actor('visitor');
    const response = await visitor.open('/login');
    const headers = response.headers();
    assert.match(headers['content-security-policy'] || '', /script-src/);
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.equal(headers['x-frame-options'], 'SAMEORIGIN');
  });

  step('visitor: signed-in pages send visitors away and show no data', async () => {
    const visitor = world.actor('visitor');
    for (const page of ['/dashboard', '/scout', '/all-data', '/users', '/admin-settings', '/server-insights']) {
      await visitor.expecting(/^401 GET \/api\//, async () => {
        await visitor.page.goto(page, { waitUntil: 'commit' });
        await visitor.until(() => ['/', '/login'].includes(visitor.path()), `${page} to send the visitor away`);
        await visitor.settle();
      });
    }
  });

  step('visitor: the API answers 401 for everything that needs an account', async () => {
    const visitor = world.actor('visitor');
    await visitor.open('/login');
    for (const [method, path, body] of [
      ['GET', '/api/auth/me'], ['GET', '/api/settings'], ['GET', '/api/scouting'], ['GET', '/api/pit-scouting'],
      ['GET', '/api/qual-scouting'], ['GET', '/api/events'], ['GET', '/api/teams'], ['GET', '/api/matches'],
      ['GET', '/api/analytics'], ['GET', '/api/admin/users'], ['GET', '/api/chat/groups'], ['GET', '/api/shares/team'],
      ['POST', '/api/scouting', { data: {} }], ['PUT', '/api/config', { configJson: '{}' }], ['DELETE', '/api/user'],
    ]) {
      const status = await visitor.expecting(/^401 /, () => visitor.page.evaluate(async ({ method: verb, path: url, body: json }) => {
        // Raw fetch: the app's client would leave the page on a 401.
        const token = document.cookie.match(/XSRF-TOKEN=([^;]+)/)?.[1] || '';
        const reply = await fetch(url, {
          method: verb, credentials: 'same-origin', body: json && JSON.stringify(json),
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': decodeURIComponent(token) },
        });
        await reply.text();
        return reply.status;
      }, { method, path, body }), { required: false });
      assert.equal(status, 401, `${method} ${path}`);
    }
  });

  step('visitor: a wrong password is refused with a message', async () => {
    const visitor = world.actor('visitor');
    await visitor.expecting(/^401 POST \/api\/auth\/login/, () => world.submitLogin(visitor,
      { ...world.accounts.superadmin, password: 'not-the-password-1' }, { status: 401 }));
    assert.equal((await visitor.waitToast(/./)).tone, 'error');
    assert.equal(visitor.path(), '/login');
  });

  step('visitor: the contact form reaches the server', async () => {
    const visitor = world.actor('visitor');
    await visitor.expecting(/^401 GET /, () => visitor.open('/contact'), { required: false });
    await visitor.fill('#contact-name', 'Workflow Visitor');
    await visitor.fill('#contact-email', 'visitor@example.com');
    await visitor.fill('#contact-team', world.team);
    await visitor.fill('#contact-message', 'Workflow test: please ignore this message.');
    // No mail server is set up, which the page has to say rather than pretend it was sent.
    const response = await visitor.expecting(/^5\d\d POST \/api\/contact/, () => visitor.during('POST', '/api/contact',
      () => visitor.click('#contact-submit-btn'), { status: [200, 500, 502, 503] }), { required: false });
    assert.equal((await visitor.waitToast(/./)).tone, response.ok() ? 'success' : 'error');
  });

  if (world.configuration.context.isMobile) {
    step('visitor: the contact page fits on a phone', async () => {
      const visitor = world.actor('visitor');
      const { page, screen } = await visitor.page.evaluate(() => ({ page: document.documentElement.scrollWidth, screen: window.screen.width }));
      assert.ok(page <= screen, `the page is ${page} pixels wide on a ${screen} pixel screen`);
    });
  }

  step('visitor: leaves', () => world.closeActor('visitor'));
}
