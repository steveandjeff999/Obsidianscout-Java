import assert from 'node:assert/strict';
import fs from 'node:fs';
import { plannedEntry, points } from '../lib/scouting.mjs';

/** Makes a link with the share window that is open, and returns its address. */
async function createShare(actor, { title, scope, pin, open }) {
  await open();
  await actor.$('#obsidian-share-modal.active').waitFor();
  await actor.fill('#share-title-input', title);
  if (scope) await actor.click(`#obsidian-share-modal [data-scope=${scope}]`);
  if (pin) await actor.fill('#share-pin-input', pin);
  await actor.during('POST', '/api/shares', () => actor.click('#share-generate-btn'));
  const url = new URL(await actor.until(() => actor.$('#share-result-url').inputValue(), 'the share link'));
  await actor.click('#share-done-btn');
  return url.pathname + url.search;
}

export default function analysisWorkflows(world, step) {
  const average = (team) => {
    const totals = [1, 2, 3].map((number) => points(plannedEntry(world, team, number)));
    return totals.reduce((sum, total) => sum + total, 0) / totals.length;
  };

  step('analytics: the data pages show what was scouted', async () => {
    const analytics = world.actor('analytics');
    for (const page of ['all-data', 'match-data', 'pit-data', 'qual-data', 'teams']) {
      await analytics.open(`/${page}`);
      const text = await analytics.until(async () => {
        const body = await analytics.$('body').innerText();
        return body.includes(String(world.red[0])) && body;
      }, `team ${world.red[0]} on /${page}`);
      assert.doesNotMatch(text, /\bNaN\b|\bundefined\b|\[object Object\]/);
    }
    await analytics.open('/match-data');
    await analytics.fill('#team-search', world.red[1]);
    await analytics.until(async () => (await analytics.$('tr.clickable-row').count()) === 3, 'the three entries of one team');
  });

  step('analytics: averages are computed correctly', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/compare');
    const [one, two] = world.red;
    const compared = await analytics.ok('GET', `/api/analytics/compare?teams=${one},${two}&eventKey=${world.event.key}`);
    const numbers = JSON.stringify(compared);
    for (const team of [one, two]) {
      const wanted = average(team);
      const found = [...numbers.matchAll(/[-\d.]+/g)].some(([value]) => Math.abs(Number(value) - wanted) < 0.06);
      assert.ok(found, `the average of team ${team} should be ${wanted.toFixed(2)}: ${numbers.slice(0, 1500)}`);
    }
    await analytics.until(async () => (await analytics.$(`#team-1-select option[value="${one}"]`).count()) > 0, 'the team list');
    await analytics.select('#team-1-select', String(one));
    await analytics.select('#team-2-select', String(two));
    await analytics.settle();
    await analytics.until(async () => {
      const text = await analytics.$('#compare-results-container').innerText();
      return text.includes(String(one)) && text.includes(String(two));
    }, 'the comparison');
  });

  step('analytics: totals add up and every ranking page opens', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/analytics');
    const all = [1, 2, 3].flatMap((number) => world.teams.map((team) => points(plannedEntry(world, team, number))));
    const total = all.reduce((sum, value) => sum + value, 0);
    await analytics.until(async () => (await analytics.$('#analytics-grid').innerText()).replace(/[.,\s]/g, '').includes(String(total)), `the total of ${total} points`);
    for (const page of ['rankings', 'projected-rankings', 'qual-rankings', 'data-validation', 'match-planning', 'event-predictor']) {
      await analytics.open(`/${page}`);
      assert.equal(analytics.path(), `/${page}`);
    }
  });

  step('analytics: draws graphs', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/graphs');
    await analytics.click('#add-event-teams');
    await analytics.click('#graph-generate');
    await analytics.until(async () => (await analytics.$('#graphs-output canvas, #graphs-output svg, #graphs-output .js-plotly-plot').count()) > 0, 'a graph');
  });

  step('analytics: predicts a match', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/predictor');
    const [match] = world.matches;
    const response = await analytics.during('GET', '/api/matches/predict', () => analytics.select('#match-select', match.matchKey));
    const prediction = await response.json();
    assert.equal(prediction.matchKey, match.matchKey);
    await analytics.settle();
    const number = async (selector) => parseFloat((await analytics.$(selector).innerText()).replace(/[^\d.-]/g, ''));
    const [red, blue] = [await number('#red-total-scouted'), await number('#blue-total-scouted')];
    // The planned entries make every red robot better than every blue one.
    assert.ok(red > blue, `red (${red}) beats blue (${blue})`);
  });

  step('analytics: saves a custom report and opens it again', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/custom-analytics');
    await analytics.click('#btn-save-report');
    await analytics.fill('#save-report-title', 'Workflow report');
    await analytics.during('POST', '/api/custom-analytics/reports', () => analytics.click('#btn-execute-save-report'));
    await analytics.open('/custom-analytics');
    await analytics.click('#btn-report-library');
    await analytics.until(async () => (await analytics.$('body').innerText()).includes('Workflow report'), 'the saved report');
  });

  step('analytics: builds a pick list that the whole team sees', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/pick-list');
    const saved = '/api/alliance-selection/picklist';
    const add = (team) => analytics.during('POST', saved, () => analytics.$('#unranked-list .pl-row').filter({ hasText: String(team) }).locator('[data-act=add]').click());
    const [first, second, avoided] = world.teams.slice(1);
    await add(first);
    await add(second);
    await analytics.during('POST', saved, () => analytics.$('#ranking-list .pl-row').nth(1).locator('[data-act=up]').click());
    await analytics.during('POST', `${saved}/dnp`, () => analytics.$('#unranked-list .pl-row').filter({ hasText: String(avoided) }).locator('[data-act=dnp]').click());
    await analytics.settle();

    const admin = world.actor('admin');
    await admin.open('/pick-list');
    const ranked = await admin.$('#ranking-list .pl-row').allInnerTexts();
    assert.equal(ranked.length, 2);
    assert.match(ranked[0], new RegExp(String(second)));
    assert.match(ranked[1], new RegExp(String(first)));
    assert.match(await admin.$('#dnp-list').innerText(), new RegExp(String(avoided)));
  });

  step('analytics: fills the alliance board and exports it', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/alliance-selection');
    const team = world.teams[1];
    await analytics.click('.slot-row[data-alliance="1"][data-slot=captain]');
    await analytics.during('POST', '/api/alliance-selection', () => analytics.$('.selector-item').filter({ hasText: String(team) }).first().click());
    await analytics.settle();
    const [download] = await Promise.all([analytics.page.waitForEvent('download'), analytics.click('#export-csv-btn')]);
    assert.match(fs.readFileSync(await download.path(), 'utf8'), new RegExp(String(team)));
    await analytics.open('/alliance-selection');
    assert.match(await analytics.$('.slot-row[data-alliance="1"][data-slot=captain]').innerText(), new RegExp(String(team)));
  });

  step('analytics: carries the alliance board into a playoff bracket', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/alliance-selection');
    await analytics.click('.slot-row[data-alliance="2"][data-slot=captain]');
    await analytics.during('POST', '/api/alliance-selection', () => analytics.$('.selector-item').filter({ hasText: String(world.teams[2]) }).first().click());
    await analytics.settle();
    await analytics.click('#open-bracket');
    await analytics.until(() => analytics.path() === '/playoff-bracket', 'the bracket page');
    const open = analytics.$('#bracket-upper button.bracket-side[data-match=F]');
    await open.first().waitFor();
    assert.equal(await open.count(), 2);
    const underdog = analytics.$('#bracket-upper button[data-match=F]:not(.is-winner)');
    const seed = await underdog.getAttribute('data-seed');
    await underdog.click();
    assert.match(await analytics.$(`#bracket-upper button[data-match=F][data-seed="${seed}"]`).getAttribute('class'), /is-picked/);
    await analytics.click('#clear-picks');
    await analytics.settle();
  });

  step('analytics: the bracket follows the playoff schedule once it is there', async () => {
    const admin = world.actor('admin');
    const analytics = world.actor('analytics');
    const alliance = (seed) => world.red.map((_, robot) => String(9800 + seed * 10 + robot));
    const added = [];
    try {
      for (const [index, [red, blue]] of [[1, 8], [4, 5], [2, 7], [3, 6]].entries()) {
        added.push(await admin.ok('POST', '/api/matches', {
          matchKey: '', eventKey: world.event.key, compLevel: 'sf', setNumber: index + 1, matchNumber: 1,
          scheduledTime: Date.UTC(new Date().getFullYear() + 1, 2, 7, 16, index * 10) / 1000, redTeams: alliance(red), blueTeams: alliance(blue),
        }));
      }
      const bracket = await analytics.ok('GET', `/api/playoff-bracket?eventKey=${world.event.key}`);
      assert.equal(bracket.source, 'schedule');
      assert.equal(bracket.size, 8);
      await analytics.open('/playoff-bracket');
      await analytics.$('#bracket-upper .bracket-match').first().waitFor();
      const upper = await analytics.$('#bracket-upper').innerText();
      for (let seed = 1; seed <= 8; seed++) assert.match(upper, new RegExp(alliance(seed)[0]));
      assert.equal(await analytics.$('#edit-alliances').isVisible(), false);
      if (process.env.SHOTS) await analytics.page.screenshot({ path: `${process.env.SHOTS}/${world.name}-schedule.png`, fullPage: true });
      await analytics.settle();
    } finally {
      for (const match of added) await admin.ok('DELETE', `/api/matches?matchKey=${encodeURIComponent(match.matchKey)}`);
    }
    const after = await analytics.ok('GET', `/api/playoff-bracket?eventKey=${world.event.key}`);
    assert.equal(after.source, 'board');
  });

  step('analytics: reads the briefing for a match', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/match-briefing');
    await analytics.during('GET', '/api/matches/briefing', () => analytics.select('#match-select', { index: 1 }));
    await analytics.$('.briefing-team').first().waitFor();
    const text = await analytics.$('#briefing').innerText();
    for (const team of [...world.red, ...world.blue]) assert.match(text, new RegExp(String(team)));
    assert.equal(await analytics.$('.briefing-team').count(), world.red.length + world.blue.length);
    const { page, screen } = await analytics.page.evaluate(() => ({ page: document.documentElement.scrollWidth, screen: window.innerWidth }));
    assert.ok(page <= screen, `the page is ${page} pixels wide on a ${screen} pixel screen`);
    await analytics.settle();
  });

  step('visitor: opens a public link without an account', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/predictor');
    await analytics.during('GET', '/api/matches/predict', () => analytics.select('#match-select', world.matches[0].matchKey));
    await analytics.settle();
    world.publicShare = await createShare(analytics, { title: 'Workflow public link', open: () => analytics.click('#btn-share-prediction') });

    const guest = await world.visitor('guest');
    await guest.open(world.publicShare);
    await guest.until(async () => (await guest.$('#view-title-text').innerText()) === 'Workflow public link', 'the shared view');
    assert.ok((await guest.$('#view-render-target').innerText()).length > 20);
  });

  step('visitor: a PIN link needs the right PIN', async () => {
    const analytics = world.actor('analytics');
    await analytics.open('/graphs');
    await analytics.click('#add-event-teams');
    await analytics.click('#graph-generate');
    await analytics.settle();
    const link = await createShare(analytics, { title: 'Workflow PIN link', scope: 'pin', pin: '482913', open: () => analytics.click('#graph-share-btn') });
    const guest = world.actor('guest');
    const enter = async (pin) => {
      await guest.fill('#pin-entry-input', pin);
      const reply = await (await guest.during('GET', /\/api\/shares\/resolve\//, () => guest.click('#pin-submit-btn'))).json();
      await guest.settle();
      return reply;
    };
    await guest.open(link);
    await guest.$('#pin-entry-input').waitFor();
    const refused = await enter('000000');
    assert.equal(refused.pinVerified, false);
    assert.equal(refused.liveDataJson || refused.snapshotDataJson || null, null, 'a wrong PIN gets no data');
    assert.equal(await guest.$('#shared-main-content').isVisible(), false);
    assert.equal((await enter('482913')).pinVerified, true);
    await guest.until(async () => (await guest.$('#view-title-text').innerText()) === 'Workflow PIN link', 'the shared view');
  });

  step('analytics: a revoked link stops working', async () => {
    const token = world.publicShare.split('/')[2].split('?')[0];
    const partner = world.actor('partner');
    await partner.open('/dashboard');
    await partner.refused([403, 404], 'POST', `/api/shares/${token}/revoke`, {});
    await world.actor('analytics').ok('POST', `/api/shares/${token}/revoke`, {});
    const guest = world.actor('guest');
    await guest.open(world.publicShare);
    await guest.$('#shared-status-banner').waitFor();
    assert.equal(await guest.$('#shared-main-content').isVisible(), false);
  });

  step('admin: manages the team\'s links on the Shared Links page', async () => {
    const admin = world.actor('admin');
    await admin.open('/shared-links');
    await admin.page.waitForTimeout(700);
    assert.equal(admin.path(), '/shared-links');
    await admin.until(async () => (await admin.$('#shares-table-body').innerText()).includes('Workflow PIN link'), 'the team\'s links');
  });

  step('visitor: sees a team\'s data only while the team makes it public', async () => {
    const guest = world.actor('guest');
    await guest.open('/public-data');
    assert.doesNotMatch(await guest.$('#public-results').innerText(), new RegExp(String(world.team)));
    const admin = world.actor('admin');
    const setPublic = async (on) => {
      await admin.open('/admin-settings');
      await admin.click('#tab-permissions');
      if (on) admin.nextDialog(/./); // publishing the team's data asks first
      await admin.$('#settings-data-public').setChecked(on);
      await admin.during('PUT', '/api/settings', () => admin.click('#permissions-save'));
    };
    await setPublic(true);
    await guest.until(async () => {
      await guest.open('/public-data');
      return (await guest.$('#public-results').innerText()).includes(String(world.team));
    }, 'the team in the public directory', 60_000);
    assert.match(await guest.$('#public-results').innerText(), new RegExp(world.event.key));
    await setPublic(false);
    await guest.until(async () => {
      await guest.open('/public-data');
      return !(await guest.$('#public-results').innerText()).includes(String(world.team));
    }, 'the team to leave the public directory', 60_000);
    await world.closeActor('guest');
  });
}
