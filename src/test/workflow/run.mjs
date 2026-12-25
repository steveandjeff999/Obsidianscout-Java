#!/usr/bin/env node
/**
 * Runs the browser workflow tests against real, throwaway servers. See README.md.
 *
 *   node src/test/workflow/run.mjs [--config name[,name]] [--only 04,05] [--list] [--jar file] [--out folder]
 *
 * --only runs the onboarding workflow (every other one needs its accounts) and the workflow files starting with those numbers.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadPlaywright, PROJECT_ROOT } from './lib/browser.mjs';
import { CONFIGURATIONS } from './matrix.mjs';

const { values } = parseArgs({
  options: { config: { type: 'string' }, list: { type: 'boolean' }, jar: { type: 'string' }, only: { type: 'string' }, out: { type: 'string' } },
});
if (values.list) {
  for (const [name, { about }] of Object.entries(CONFIGURATIONS)) console.log(`${name.padEnd(22)} ${about}`);
  process.exit(0);
}
const fail = (message) => { console.error(message); process.exit(2); };

const names = values.config ? values.config.split(',').map((name) => name.trim()) : Object.keys(CONFIGURATIONS);
for (const name of names) if (!CONFIGURATIONS[name]) fail(`Unknown configuration "${name}". Use --list to see them.`);
const jar = path.resolve(values.jar || path.join(PROJECT_ROOT, 'build', 'libs', 'obsidianscout-server.jar'));
if (!fs.existsSync(jar)) fail(`No server at ${jar}. Build it first: gradlew shadowJar`);
try { loadPlaywright(); } catch (error) { fail(error.message); }
if (spawnSync(process.env.WORKFLOW_JAVA || 'java', ['-version']).status !== 0) fail('Java was not found. Install JDK 25 or set WORKFLOW_JAVA.');

const out = path.resolve(values.out || path.join(PROJECT_ROOT, 'build', 'workflow-tests'));
const results = [];
for (const name of names) {
  const dir = path.join(out, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // The server runs from its own copy: rebuilding the jar during a run would break it halfway.
  const ownJar = path.join(dir, 'server.jar');
  fs.copyFileSync(jar, ownJar);
  const started = Date.now();
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [
      '--test', '--test-reporter=spec', '--test-reporter-destination=stdout',
      '--test-reporter=junit', `--test-reporter-destination=${path.join(dir, 'junit.xml')}`,
      fileURLToPath(new URL('./workflow.test.mjs', import.meta.url)),
    ], { stdio: 'inherit', env: { ...process.env, WORKFLOW_CONFIG: name, WORKFLOW_JAR: ownJar, WORKFLOW_DIR: dir, WORKFLOW_ONLY: values.only || '' } });
    child.once('error', () => resolve(1));
    child.once('exit', (exitCode) => resolve(exitCode ?? 1));
  });
  fs.rmSync(ownJar, { force: true, maxRetries: 10, retryDelay: 200 });
  results.push({ name, passed: code === 0, seconds: Math.round((Date.now() - started) / 1000) });
}

console.log('\nWorkflow tests');
for (const { name, passed, seconds } of results) console.log(`  ${passed ? 'PASS' : 'FAIL'}  ${name} (${seconds}s)`);
console.log(`Reports, server logs and failure evidence: ${out}`);
process.exit(results.every((result) => result.passed) ? 0 : 1);
