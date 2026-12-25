/**
 * Starts the real server jar in a throwaway folder: its own config, database, secrets, logs and ports.
 * Nothing is read from or written to the project's config/ or data/ folders.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';

const JVM_OPENS = [
  'java.base/java.lang', 'java.base/java.lang.reflect', 'java.base/java.io', 'java.base/java.nio',
  'java.base/sun.nio.ch', 'java.base/java.util', 'java.base/java.util.concurrent', 'jdk.unsupported/sun.misc',
].map((name) => `--add-opens=${name}=ALL-UNNAMED`);

/** Never one of the ports a real ObsidianScout uses: the OS picks a free one. */
export async function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function merge(base, extra) {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra || {})) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value) ? merge(out[key] || {}, value) : value;
  }
  return out;
}

function get(url) {
  const client = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    // The HTTPS configuration uses the certificate the server signs for itself.
    const req = client.get(url, { rejectUnauthorized: false, timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.once('timeout', () => req.destroy(new Error('timed out')));
    req.once('error', reject);
  });
}

export class TestServer {
  constructor({ jar, dir, config = {}, https: useHttps = false, java = process.env.WORKFLOW_JAVA || 'java' }) {
    Object.assign(this, { jar: path.resolve(jar), dir: path.resolve(dir), overrides: config, useHttps, java });
    // Made fresh for each run and only ever valid on this throwaway server.
    this.superadmin = { username: 'superadmin', teamNumber: 0, program: 'FRC', password: `Wf-${crypto.randomBytes(15).toString('base64url')}-1a` };
    this.child = null;
    this.output = '';
  }

  async prepare() {
    fs.mkdirSync(path.join(this.dir, 'config'), { recursive: true });
    this.httpPort = await freePort();
    this.httpsPort = this.useHttps ? await freePort() : 8443;
    this.httpUrl = `http://localhost:${this.httpPort}`;
    this.baseUrl = this.useHttps ? `https://localhost:${this.httpsPort}` : this.httpUrl;
    const config = merge({
      server: {
        host: '127.0.0.1', port: this.httpPort, cookieSecure: this.useHttps,
        https: { enabled: this.useHttps, port: this.httpsPort }, mdns: { enabled: false },
      },
      database_type: 'sqlite',
      database: { type: 'sqlite', sqlite: { file: 'data/workflow.db' } },
      site_url: this.baseUrl,
      seed: { adminUsername: 'superadmin', adminTeamNumber: 0, adminPassword: this.superadmin.password },
      // Anything that downloads software, talks to other machines, or updates the server stays off.
      gist_update: { enabled: false },
      local_ai: { auto_install_tiers: [] },
      redis: { enabled: false },
      blob_storage: { enabled: false },
      quorum_fallback: { enabled: false },
      auto_backup: { enabled: false },
    }, this.overrides);
    fs.writeFileSync(path.join(this.dir, 'config', 'app-config.json'), JSON.stringify(config, null, 2));
  }

  async start({ timeoutMs = 120_000 } = {}) {
    if (!this.baseUrl) await this.prepare();
    const args = [
      '-Djava.awt.headless=true', ...JVM_OPENS, '--enable-native-access=ALL-UNNAMED', '--sun-misc-unsafe-memory-access=allow',
      // A dead local proxy: the server's calls to TBA, Statbotics etc. fail at once, so results never depend on them.
      '-Dhttp.proxyHost=127.0.0.1', '-Dhttp.proxyPort=9', '-Dhttps.proxyHost=127.0.0.1', '-Dhttps.proxyPort=9',
      '-Dhttp.nonProxyHosts=localhost|127.*', `-Djava.io.tmpdir=${path.join(this.dir, 'tmp')}`,
      '-Xms256m', '-Xmx1024m', '-jar', this.jar,
    ];
    fs.mkdirSync(path.join(this.dir, 'tmp'), { recursive: true });
    const child = spawn(this.java, args, { cwd: this.dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.child = child;
    let failure = null;
    child.once('error', (error) => { failure = error; });
    const log = fs.createWriteStream(path.join(this.dir, 'server-output.log'), { flags: 'a' });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => { this.output += chunk; log.write(chunk); });
    }
    child.once('exit', () => log.end());

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (failure || child.exitCode !== null) {
        throw new Error(`Server stopped while starting (${failure?.message || `exit ${child.exitCode}`}):\n${this.output.slice(-4000)}`);
      }
      const ready = await get(`${this.baseUrl}/api/cluster/status`).catch(() => null);
      if (ready?.status === 200 && JSON.parse(ready.body).dbReady === true) return this;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await this.stop();
    throw new Error(`Server was not ready after ${timeoutMs / 1000}s:\n${this.output.slice(-4000)}`);
  }

  async stop() {
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 20_000);
    await exited;
    clearTimeout(force);
  }

  /** Stops and starts again on the same database, ports and secrets. */
  async restart() {
    await this.stop();
    await this.start();
  }
}
