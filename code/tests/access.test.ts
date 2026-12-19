import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Pool } from 'pg';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { issueInvite, revokeInvite, trafficGuard } from '../server/access.js';
import { loadConfig } from '../server/config.js';
import { startStudio } from '../server/http.js';
import { migrate, pauseRun, recoverStaleRuns, startRun, cancelRun } from '../server/db/index.js';
import { containsProviderKey } from '../server/credentials.js';
import { isolatedPool } from './isolated-db.js';
import { temp, fixture } from './studio.js';
import { takeInvitation } from '../web/invite.js';
import { Showcase, ShowcasePlayer, WorkshopDemos } from '../web/showcase.js';
import type { Health } from '../web/client.js';

const opts = { skip: !process.env.DATABASE_URL };
const prod = {
  PROOF_MODE: 'public',
  PROOF_RUNNER_SOCKET: '/run/proof-runner/runner.sock',
  PROOF_STUDIO_HOST: 'studio.example.com',
  PROOF_PREVIEW_HOST: 'preview.example.com',
  PROOF_APPS_HOST: 'apps.example.com',
};
const site = 'https://studio.example.com';
const localOrigin = 'http://127.0.0.1';
const sample = { template: 'coffee' };
const name = { name: '邀请试用' };
type Project = { projectId: string; token: string };

test('the demo-only deployment probe requires explicit empty keys and preserves production checks', () => {
  // Exercise the exact unprivileged probe without reading any host credentials or starting services.
  const script = readFileSync(new URL('../deploy/check.sh', import.meta.url), 'utf8');
  const probe = script.match(/<<'JS'\n([\s\S]*?)\nJS\n/)?.[1];
  assert(probe);
  const blank = { DEEPSEEK_API_KEY: '', DASHSCOPE_API_KEY: '', PIXABAY_API_KEY: '' };
  const check = (profile: string, changes: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-', profile], {
      input: probe,
      env: { ...prod, NODE_ENV: 'production', DATABASE_URL: 'postgres://localhost/test', ...blank, ...changes },
      encoding: 'utf8',
    });
    assert.doesNotMatch(result.stdout + result.stderr, /test-only-credential/);
    return result.status;
  };
  const value = 'test-only-credential';
  assert.equal(check('demo-only'), 0);
  for (const key of Object.keys(blank)) assert.equal(check('demo-only', { [key]: value }), 1);
  assert.equal(check('demo-only', { DEEPSEEK_API_KEY: undefined }), 1);
  assert.equal(check('demo-only', { DATABASE_URL: '' }), 1);
  assert.equal(check('full'), 1);
  assert.equal(check('full', { DEEPSEEK_API_KEY: value, DASHSCOPE_API_KEY: value }), 0);
});

test('the public sample only offers available actions while AI is offline or tasks are paused', () => {
  const health: Health = {
    access: 'guest',
    ready: true,
    database: true,
    builder: true,
    modelConfigured: false,
    mode: 'fixture',
    demoUrl: 'https://preview.example.com/showcase',
  };
  const render = (changes: Partial<Health>) =>
    renderToStaticMarkup(createElement(Showcase, { health: { ...health, ...changes } }));
  assert.match(render({}), /AI 制作暂未开放/);
  assert.match(render({}), /观看验收录像/);
  assert.match(render({}), /观看完整演示/);
  assert.match(render({ demoUrl: null, access: 'paused' }), /观看完整演示/);
  assert.doesNotMatch(render({}), /<video|<iframe|\.mp4|\/api\/demo\//);
  assert.doesNotMatch(render({ demoUrl: null }), /邀请链接|试用咖啡点单页|观看验收录像/);
  assert.match(render({ access: 'paused' }), /已有项目仍可查看/);
  assert.match(render({ mode: 'agent', modelConfigured: true }), /专属邀请链接/);
});

test('the tour, live sample and verification recording only mount their own media', () => {
  const render = (initial: 'tour' | 'sample' | 'video') =>
    renderToStaticMarkup(createElement(ShowcasePlayer, {
      initial,
      demoUrl: 'https://preview.example.com/showcase',
      close() {},
    }));
  assert.match(render('tour'), /<video[^>]*src="\/demo\/proof-tour\.mp4"/);
  assert.match(render('tour'), /controls=""[^>]*autoPlay=""[^>]*playsInline=""/i);
  assert.doesNotMatch(render('tour'), /<iframe|\/api\/demo\/video/);
  assert.match(render('sample'), /<iframe sandbox="allow-scripts"[^>]*referrerPolicy="no-referrer"/i);
  assert.doesNotMatch(render('sample'), /<video/);
  assert.match(render('video'), /<video[^>]*src="\/api\/demo\/video"/);
  assert.doesNotMatch(render('video'), /<iframe|\.mp4/);
});

test('the workshop only offers live repair when the project can actually run', () => {
  const health: Health = {
    access: 'invited',
    ready: true,
    database: true,
    builder: true,
    modelConfigured: true,
    mode: 'agent',
    verifier: true,
  };
  const render = (changes: Partial<Health> = {}, creating?: 'repair' | 'project') =>
    renderToStaticMarkup(createElement(WorkshopDemos, {
      health: { ...health, ...changes },
      creating,
      repair() {},
    }));
  assert.match(render(), /体验自动修复/);
  assert.match(render(), /观看完整演示/);
  assert.doesNotMatch(render(), /<video|disabled/);
  assert.match(render({}, 'project'), /class="repair-demo" disabled/);
  assert.match(render({}, 'repair'), /正在打开/);
  for (const change of [
    { access: 'guest' }, { access: 'paused' }, { verifier: false }, { ready: false }, { mode: 'fixture' },
  ] as const) {
    assert.doesNotMatch(render(change), /体验自动修复/);
    assert.match(render(change), /观看完整演示/);
  }
});

test('production rejects missing, insecure, wildcard and shared hosts and a missing runner', () => {
  assert.equal(loadConfig(prod).origins?.studio, site);
  assert.equal(loadConfig({}).mode, 'local');
  for (const env of [
    { NODE_ENV: 'production' },
    { ...prod, PROOF_MODE: 'local' },
    { ...prod, PROOF_RUNNER_SOCKET: '' },
    { ...prod, PROOF_PREVIEW_HOST: prod.PROOF_APPS_HOST },
    ...['http://bad.test', '*.example.com', 'example.com:443', '127.0.0.1', ''].map((PROOF_APPS_HOST) => ({
      ...prod,
      PROOF_APPS_HOST,
    })),
  ]) {
    assert.throws(() => loadConfig(env));
  }
});

test('the fragment is scrubbed even on malformed invites and cannot be used as a prompt', () => {
  let cleared = 0;
  const clear = () => {
    cleared++;
  };
  const code = 'Q'.repeat(43);
  assert.equal(takeInvitation('#project/other', clear), undefined);
  assert.equal(takeInvitation('#invite/invalid', clear), '');
  assert.equal(takeInvitation('#invite/' + code, clear), code);
  assert.equal(cleared, 2);
  assert(containsProviderKey(site + '/#invite/' + code));
});

test('edge buckets have independent, bounded windows per client', () => {
  const limit = trafficGuard();
  for (let i = 0; i < 12; i++) limit('127.0.0.1', 'redeem', 10);
  assert.throws(() => limit('127.0.0.1', 'redeem', 20), { statusCode: 429 });
  limit('127.0.0.1', 'read', 20);
  limit('::1', 'redeem', 20);
  limit('127.0.0.1', 'redeem', 60011);
});

async function setup(t: TestContext, env: NodeJS.ProcessEnv = prod, webRoot?: string) {
  const root = await temp(t);
  const schema = 'invite_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
  await admin.query('CREATE SCHEMA ' + schema);
  const pool = await isolatedPool(process.env.DATABASE_URL, schema);
  const config = { ...loadConfig(env), apiPort: 0, previewPort: 0, storeRoot: root };
  if (webRoot) config.webRoot = webRoot;
  const edge = config.origins;
  await migrate(pool);
  let calls = 0;
  const start = () =>
    startStudio(pool, config, async () => {
      calls++;
      return fixture('<html><body>固定示例</body></html>');
    });
  let s = await start();
  t.after(async () => {
    await s.close();
    await pool.end();
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await admin.end();
  });
  const proxy = (origin: string): Record<string, string> =>
    edge ? { 'x-proof-site': origin, 'x-proof-client': '192.0.2.1' } : {};
  const request = (
    path: string,
    params: { body?: object; cookie?: string; token?: string; origin?: string; via?: string } = {},
  ) => {
    const { body, cookie, token, origin, via } = params;
    return fetch(s.url + '/api' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...proxy(via ?? site),
        ...(cookie && { cookie }),
        ...(token && { authorization: 'Bearer ' + token }),
        ...(body && { 'content-type': 'application/json', origin: origin ?? edge?.studio ?? s.url }),
      },
      body: body && JSON.stringify(body),
    });
  };
  const enter = async (code: string) => {
    const res = await request('/invite', { body: { code } });
    assert.equal(res.status, 200);
    const header = res.headers.get('set-cookie')!;
    assert.match(header, /HttpOnly; SameSite=Strict/);
    if (edge) assert.match(header, /^__Host-proof=.*; Secure$/);
    assert(!header.includes(code));
    assert(!(await res.text()).includes(code));
    return header.split(';')[0];
  };
  const project = async (cookie: string) => {
    const res = await request('/projects', { cookie, body: name });
    assert.equal(res.status, 201);
    return (await res.json()) as Project;
  };
  return {
    pool,
    request,
    enter,
    project,
    get calls() {
      return calls;
    },
    get server() {
      return s;
    },
    proxy,
    async restart() {
      await s.close();
      s = await start();
    },
  };
}

for (const [mode, env] of [
  ['local', {}],
  ['public', prod],
] as const) {
  test(`the ${mode} studio streams the public tour with byte seeking and no project access`, opts, async (t) => {
    const root = await temp(t);
    const f = await setup(t, env, root);
    const path = '/demo/proof-tour.mp4';
    const file = join(root, path);
    const headers = f.proxy(site);
    const tour = (extra: Record<string, string> = {}, method = 'GET') =>
      fetch(f.server.url + path, { method, headers: { ...headers, ...extra } });
    assert.equal((await tour()).status, 404);
    await mkdir(join(root, 'demo'));
    await writeFile(file, '0123456789');
    await writeFile(join(root, 'demo/other.mp4'), 'private');
    const head = await tour({}, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal(head.headers.get('content-type'), 'video/mp4');
    assert.equal(head.headers.get('content-length'), '10');
    assert.equal(head.headers.get('accept-ranges'), 'bytes');
    assert.equal(head.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.match(head.headers.get('cache-control')!, /public, max-age=300/);
    assert.match(head.headers.get('content-security-policy')!, /media-src 'self'/);
    assert.equal(await (await tour()).text(), '0123456789');
    for (const [range, start, end] of [
      ['0-1', 0, 1],
      ['2-', 2, 9],
      ['-3', 7, 9],
      ['8-50', 8, 9],
    ] as const) {
      const chunk = await tour({ range: 'bytes=' + range });
      assert.equal(chunk.status, 206);
      assert.equal(chunk.headers.get('content-range'), `bytes ${start}-${end}/10`);
      assert.equal(chunk.headers.get('content-length'), String(end - start + 1));
      assert.equal(await chunk.text(), '0123456789'.slice(start, end + 1));
    }
    for (const range of ['10-', '7-2', '-0', '-', '1-2,4-5']) {
      const response = await tour({ range: 'bytes=' + range });
      assert.equal(response.status, 416);
      assert.equal(response.headers.get('content-range'), 'bytes */10');
    }
    const stale = await tour({ range: 'bytes=4-', 'if-range': 'Mon, 01 Jan 1990 00:00:00 GMT' });
    assert.equal(stale.status, 200);
    assert.equal(await stale.text(), '0123456789');
    assert.equal((await fetch(f.server.previewUrl + path)).status, 404);
    assert.equal((await fetch(f.server.url + '/demo/other.mp4', { headers })).status, 404);
    assert.equal((await tour({ origin: 'https://apps.example.com' })).status, 403);
    if (mode === 'public') {
      assert.equal((await tour(f.proxy('https://preview.example.com'))).status, 403);
      assert.equal((await f.request('/projects', { body: name })).status, 403);
      assert.equal((await f.request('/demo/video')).status, 404);
    }
    await unlink(file);
    await symlink('other.mp4', file);
    assert.equal((await tour()).status, 404);
  });
}

test(
  'anonymous visitors cannot create projects, redeem cross-site, or send requests through the wrong proxy',
  opts,
  async (t) => {
    const f = await setup(t);
    const a = await issueInvite(f.pool, 24, 1, 5);
    assert.equal((await fetch(f.server.url + '/api/health')).status, 403);
    assert.equal((await f.request('/projects', { body: name })).status, 403);
    assert.equal((await f.request('/invite', { body: { code: a.code }, origin: localOrigin })).status, 403);
    assert.equal(
      (await f.request('/invite', { body: { code: a.code }, via: 'https://apps.example.com' })).status,
      403,
    );
    const cookie = await f.enter(a.code);
    assert.equal((await f.request('/invite', { body: { code: a.code }, cookie })).status, 200);
    assert.equal((await f.request('/invite', { body: { code: a.code } })).status, 403);
    const project = await f.project(cookie);
    const path = '/projects/' + project.projectId;
    assert.equal((await f.request(path, { cookie })).status, 404);
    assert.equal((await f.request(path + '/runs', { body: sample, token: project.token })).status, 403);
    const other = await f.enter((await issueInvite(f.pool, 24, 1, 1)).code);
    assert.equal(
      (await f.request(path + '/runs', { body: sample, token: project.token, cookie: other })).status,
      404,
    );
    assert.equal(f.calls, 0);
    const rows = (
      await f.pool.query(
        'SELECT row_to_json(i),row_to_json(s) AS session FROM proof_invites i JOIN proof_sessions s ON s.invite_id=i.id',
      )
    ).rows;
    assert(!JSON.stringify(rows).includes(a.code));
    assert(!JSON.stringify(rows).includes(cookie.split('=')[1]));
  },
);

test(
  'invitation survives restart, current app remains readable after revocation, frames are origin-bound',
  opts,
  async (t) => {
    const f = await setup(t);
    const a = await issueInvite(f.pool, 24, 1, 1);
    const cookie = await f.enter(a.code);
    const { projectId, token } = await f.project(cookie);
    const path = '/projects/' + projectId;
    const run = await f.request(path + '/runs', { body: sample, token, cookie });
    assert.equal(run.status, 202);
    const state = async () => (await f.request(path, { token })).json();
    for (let n = 0; n < 100 && (await state()).runs[0].status === 'running'; n++)
      await new Promise((r) => setTimeout(r, 20));
    const build = (await state()).builds[0];
    assert.ok(build);
    assert.equal(f.calls, 1);
    await f.restart();
    assert.equal((await f.request(path + '/runs', { body: sample, token, cookie })).status, 429);
    assert(await revokeInvite(f.pool, a.id));
    assert.equal((await f.request('/projects', { body: name, cookie })).status, 403);
    assert.equal((await f.request(path + '/runs', { body: sample, cookie, token })).status, 403);
    assert.equal((await state()).builds[0].id, build.id);
    const ticket = await (
      await f.request(path + '/builds/' + build.id + '/preview', { body: {}, token })
    ).json();
    const url = new URL(ticket.url);
    assert.equal(url.origin, 'https://preview.example.com');
    const frame = await fetch(f.server.previewUrl + url.pathname, { headers: f.proxy(url.origin) });
    assert.equal(frame.status, 200);
    const csp = frame.headers.get('content-security-policy')!;
    assert.match(csp, /sandbox allow-scripts/);
    assert(csp.includes('frame-ancestors ' + site));
    assert.equal(
      (await fetch(f.server.previewUrl + url.pathname, { headers: f.proxy('https://apps.example.com') }))
        .status,
      403,
    );
  },
);

test(
  'task quotas apply across projects and browser sessions, and an abandoned wait releases the global slot',
  opts,
  async (t) => {
    const f = await setup(t, { PROOF_MODE: 'invite' });
    const a = await issueInvite(f.pool, 24, 2, 40);
    const left = await f.enter(a.code),
      right = await f.enter(a.code);
    const p = await f.project(left),
      q = await f.project(right);
    const { rows } = await f.pool.query('SELECT id FROM proof_sessions WHERE invite_id=$1', [a.id]);
    const guest = { inviteId: a.id, sessionId: rows[0].id };
    const start = (k: Project) => startRun(f.pool, { ...k, prompt: '测试', guest });
    const stalled = await start(p);
    await pauseRun(f.pool, stalled.id, '需要哪一款？', []);
    assert.deepEqual(await recoverStaleRuns(f.pool), []);
    await f.pool.query("UPDATE runs SET heartbeat_at=now()-interval '21 minutes' WHERE id=$1", [stalled.id]);
    assert.deepEqual(await recoverStaleRuns(f.pool), [stalled.id]);
    for (let i = 0; i < 4; i++) {
      const r = await start(p);
      await cancelRun(f.pool, p.projectId, p.token, r.id);
    }
    assert.equal(
      (await f.request('/projects/' + q.projectId + '/runs', { body: sample, token: q.token, cookie: right }))
        .status,
      429,
    );
    await f.pool.query("UPDATE runs SET created_at=created_at-interval '2 hours'");
    await f.pool.query('UPDATE proof_controls SET tasks=false');
    await assert.rejects(start(q), { statusCode: 503 });
    assert.equal((await f.request('/projects', { body: name, cookie: right })).status, 503);
    await f.pool.query('UPDATE proof_controls SET tasks=true');
    const next = await start(q);
    await pauseRun(f.pool, next.id, '确认？', []);
    await f.pool.query("UPDATE proof_invites SET expires_at=clock_timestamp()-interval '1 second'");
    assert.deepEqual(await recoverStaleRuns(f.pool), [next.id]);
    assert.equal((await f.request('/projects', { body: name, cookie: right })).status, 403);
  },
);

test(
  'a local-only studio refuses forwarded traffic and does not expose the invitation API',
  opts,
  async (t) => {
    const f = await setup(t, {});
    assert.equal(
      (await fetch(f.server.url + '/api/health', { headers: { 'x-forwarded-for': '192.0.2.8' } })).status,
      403,
    );
    assert.equal((await f.request('/invite', { body: { code: 'q'.repeat(43) } })).status, 404);
  },
);
