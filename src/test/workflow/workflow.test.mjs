/** Runs every workflow under one configuration (WORKFLOW_CONFIG). Start it with `node run.mjs`, not directly. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { World } from './lib/world.mjs';
import { CONFIGURATIONS } from './matrix.mjs';

const name = process.env.WORKFLOW_CONFIG;
const configuration = CONFIGURATIONS[name];
assert.ok(configuration, `Unknown configuration "${name}". Known: ${Object.keys(CONFIGURATIONS).join(', ')}`);

const world = new World(name, configuration, { jar: process.env.WORKFLOW_JAR, workDir: process.env.WORKFLOW_DIR });
let stoppedBy = null;
let failures = 0;

describe(`${name}: ${configuration.about}`, { concurrency: false }, () => {
  before(() => world.start(), { timeout: 180_000 });
  after(async () => {
    fs.writeFileSync(path.join(world.workDir, 'timings.json'), JSON.stringify(timings, null, 2));
    await world.close({ failed: failures > 0 });
  }, { timeout: 180_000 });

  const timings = {};
  /**
   * One workflow step. It passes only if its own checks hold AND no browser had an unplanned JavaScript error, failed
   * request or dialog meanwhile. A step with a [knownIssue] checks how the app should behave but doesn't yet: it is
   * reported as "todo" and doesn't fail the run. Remove the note once the app is fixed.
   * Later steps build on [critical] ones, so when one of those fails the rest are skipped.
   */
  const step = (title, run, { critical = false, timeout = 180_000, knownIssue } = {}) => {
    test(title, { timeout, todo: knownIssue }, async (context) => {
      if (stoppedBy) return context.skip(`needs "${stoppedBy}"`);
      const started = Date.now();
      try {
        await run(context.signal);
        for (const actor of world.actors.values()) await actor.settle().catch(() => {});
        const problems = world.takeProblems();
        assert.equal(problems.length, 0, `The workflow finished, but the app reported:\n  ${[...new Set(problems)].join('\n  ')}`);
      } catch (error) {
        if (!knownIssue) failures += 1;
        if (critical) stoppedBy = title;
        const problems = world.takeProblems();
        if (problems.length) error.message += `\nThe app also reported:\n  ${[...new Set(problems)].join('\n  ')}`;
        await world.saveEvidence(title);
        throw error;
      } finally {
        timings[title] = Date.now() - started;
      }
    });
  };

  const only = (process.env.WORKFLOW_ONLY || '').split(',').filter(Boolean);
  const wanted = (file) => !only.length || [...only, '02'].some((number) => file.startsWith(number));
  const files = fs.readdirSync(new URL('./workflows/', import.meta.url)).filter((file) => file.endsWith('.mjs') && wanted(file)).sort();
  const registered = Promise.all(files.map((file) => import(`./workflows/${file}`)));
  return registered.then((modules) => modules.forEach((module) => module.default(world, step)));
});
