import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { loadConfig } from '../server/config.js';
import { issueInvite } from '../server/access.js';
import { startStudio } from '../server/http.js';
import { migrate } from '../server/db/index.js';
import { isolatedPool } from './isolated-db.js';
import { temp, fixture } from './studio.js';
import { artifacts } from '../server/artifacts.js';

test(
  'Caddy serves TLS on three isolated hosts, strips forwarded identities, and enforces secure invitations',
  { skip: !process.env.DATABASE_URL || !process.env.PROOF_TEST_CADDY, timeout: 30000 },
  async (t) => {
    const root = await temp(t);
    const schema = 'edge_' + randomUUID().replaceAll('-', '');
    const admin = new Pool({ connectionString: process.env.DATABASE_URL });
    await admin.query('CREATE SCHEMA ' + schema);
    const pool = await isolatedPool(process.env.DATABASE_URL, schema);
    t.after(async () => {
      await pool.end();
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      await admin.end();
    });
    await migrate(pool);
    const env = {
      PROOF_STUDIO_HOST: 'studio.example.test',
      PROOF_PREVIEW_HOST: 'preview.example.test',
      PROOF_APPS_HOST: 'apps.example.test',
    };
    const config = {
      ...loadConfig({ ...env, PROOF_MODE: 'public', PROOF_RUNNER_SOCKET: '/run/proof-runner/runner.sock' }),
      apiPort: 0,
      previewPort: 0,
      storeRoot: root,
      webRoot: join(root, 'web'),
    };
    const tour = '/demo/proof-tour.mp4';
    await mkdir(join(config.webRoot, 'demo'), { recursive: true });
    await writeFile(join(config.webRoot, tour), '0123456789');
    const studio = await startStudio(pool, config);
    t.after(() => studio.close());
    const sample = fixture('<html><head></head><body>OK</body></html>');
    await artifacts(root).save(sample);
    await pool.query('INSERT INTO proof_demo(digest,video) VALUES($1,$1)', [sample.digest]);
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const caddyfile = (await readFile('deploy/Caddyfile', 'utf8'))
      .replace(
        'admin off',
        'admin off\n auto_https disable_redirects\n local_certs\n skip_install_trust\n storage file_system {\n root ' +
          root +
          '/storage\n }',
      )
      .replaceAll('127.0.0.1:4617', new URL(studio.url).host)
      .replaceAll('127.0.0.1:4618', new URL(studio.previewUrl).host)
      .replace(/^(\{\$PROOF_\w+_HOST\}) \{/gm, '$1:' + port + ' {\n bind 127.0.0.1');
    await writeFile(join(root, 'Caddyfile'), caddyfile);
    const child = spawn(
      process.env.PROOF_TEST_CADDY!,
      ['run', '--config', join(root, 'Caddyfile'), '--adapter', 'caddyfile'],
      {
        cwd: root,
        env: { ...env, HOME: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, PATH: '/usr/bin:/bin' },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let logs = '';
    child.stderr.on('data', (b) => {
      logs += b;
    });
    try {
      const rootCert = join(root, 'storage/pki/authorities/local/root.crt');
      let ca: Buffer | undefined;
      for (let i = 0; i < 150 && !ca && child.exitCode === null; i++) {
        await wait(50);
        ca = await readFile(rootCert).catch(() => undefined);
      }
      assert.ok(ca, logs.slice(-460));
      for (let i = 0; i < 150 && (logs.match(/certificate obtained successfully/g) || []).length < 3; i++)
        await wait(40);
      assert.ok((logs.match(/certificate obtained successfully/g) || []).length >= 3, logs.slice(-900));
      const get = (host: string, path: string, body?: object, headers: Record<string, string> = {}) =>
        new Promise<{ status: number; body: string; cookie?: string; csp?: string }>((resolve, reject) => {
          const req = request(
            {
              agent: false,
              ca,
              hostname: '127.0.0.1',
              servername: host,
              port,
              path,
              method: body ? 'POST' : 'GET',
              headers: {
                host,
                origin: 'https://' + host,
                'content-type': 'application/json',
                'x-proof-site': 'spoofed',
                'x-proof-client': 'invalid',
                ...headers,
              },
            },
            (res) => {
              let text = '';
              res.on('data', (b) => {
                text += b;
              });
              res.on('end', () =>
                resolve({
                  status: res.statusCode!,
                  body: text,
                  cookie: res.headers['set-cookie']?.[0],
                  csp: String(res.headers['content-security-policy'] ?? ''),
                }),
              );
            },
          );
          req.on('error', reject);
          req.end(body ? JSON.stringify(body) : undefined);
        });
      const { PROOF_STUDIO_HOST: home, PROOF_PREVIEW_HOST: preview, PROOF_APPS_HOST: apps } = env;
      const health = await get(home, '/api/health');
      assert.equal(JSON.parse(health.body).access, 'guest');
      const segment = await get(home, tour, undefined, { range: 'bytes=0-1' });
      assert.equal(segment.status, 206);
      assert.equal(segment.body, '01');
      for (const host of [apps, preview]) {
        assert.equal((await get(host, '/api/health')).status, 404);
        assert.equal((await get(host, tour)).status, 404);
      }
      assert.equal((await get(apps, '/showcase')).status, 404);
      const publicPage = await get(preview, '/showcase');
      assert.equal(publicPage.body, sample.html);
      assert.ok(publicPage.csp?.includes('frame-ancestors https://' + home));
      const invite = await issueInvite(pool, 1, 1, 1);
      const response = await get(home, '/api/invite', { code: invite.code });
      assert.equal(response.status, 200);
      assert.match(response.cookie!, /^__Host-proof=.*; HttpOnly; SameSite=Strict; Secure$/);
      const cookie = response.cookie!.split(';')[0];
      assert.equal((await get(home, '/api/projects', { name: 'Test' }, { cookie })).status, 201);
      assert.equal(
        (await get(home, '/api/projects', { name: 'Test' }, { cookie, origin: 'https://' + apps })).status,
        403,
      );
      assert.equal((await get(home, '/api/projects', { name: 'Test' })).status, 403);
      assert(!logs.includes(invite.code));
    } finally {
      if (child.exitCode === null && !child.signalCode) {
        const done = once(child, 'exit');
        child.kill('SIGTERM');
        await done;
      }
    }
  },
);
