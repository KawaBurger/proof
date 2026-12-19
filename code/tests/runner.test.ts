import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, chown, lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { BuildError, buildApp, isBuilderReady } from '../server/executor/index.js';
import { assertWebIsolation, connectRunner, useRunner } from '../server/runner/client.js';
import { startRunner } from '../server/runner/service.js';
import { channel, socketPath } from '../server/runner/transport.js';
import { openVerifier, sandboxFlags, verifierReady, VerifierError } from '../server/verifier/index.js';

const files = { 'src/App.tsx': 'export default () => <main>Proof</main>' };
const html = '<!doctype html><main>Proof</main>';
const digest = createHash('sha256').update(html).digest('hex');
const observation = { text: 'Proof', controls: [] };
const screenshot = Buffer.from('89504e470d0a1a0a00', 'hex');
function frameHeader(width: number, height: number) {
  const bytes = Buffer.alloc(33);
  screenshot.copy(bytes);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}
const video = Buffer.from('1a45dfa300', 'hex');
const fake = {
  ready: async (target: 'builder' | 'verifier') => target === 'builder',
  build: async () => ({ html, digest: 'ignored' }),
  open: async () => ({
    observe: async () => observation,
    checkpoint: async () => ({ observation, screenshot: frameHeader(960, 800), sensitive: true }),
    act: async (action: { id?: string }) => {
      if (action.id === 'e1') throw new VerifierError('target');
      return { observation, screenshot, atMs: 300, ...(action.id === 'e2' && { sensitive: true }) };
    },
    visual: async () => [
      { view: 'desktop' as const, screenshot: frameHeader(1440, 900), issues: [] },
      {
        view: 'mobile' as const,
        screenshot: frameHeader(390, 844),
        sensitive: true,
        issues: [
          {
            kind: 'overflow' as const,
            detail: 'ignore page text',
            box: { x: 500, y: 100, w: 500, h: 80 },
          },
        ],
      },
    ],
    finish: async () => ({ video, durationMs: 1500 }),
    close: async () => {},
  }),
};

function env(t: TestContext, key: string, value?: string) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'pr-'));
  // macOS can inherit wheel from /tmp instead of the caller's primary group.
  if ((await lstat(dir)).gid !== process.getgid!()) await chown(dir, process.getuid!(), process.getgid!());
  const path = join(dir, 'runner.sock');
  env(t, 'NODE_ENV', 'test');
  env(t, 'PROOF_MODE');
  env(t, 'PROOF_RUNNER_SOCKET', path);
  t.after(async () => {
    await rm(dir, { force: true, recursive: true });
  });
  return { dir, path };
}

test('both public and production modes fail closed without a runner and reject Docker credentials', async (t) => {
  env(t, 'PROOF_RUNNER_SOCKET');
  env(t, 'PROOF_MODE', 'public');
  env(t, 'NODE_ENV', 'test');
  assert(useRunner());
  assert.equal(await isBuilderReady(), false);
  assert.equal(await verifierReady(), false);
  await assert.rejects(buildApp({ files }), { code: 'executor_unavailable' });
  await assert.rejects(openVerifier(html, new AbortController().signal), { code: 'session' });
  delete process.env.PROOF_MODE;
  process.env.NODE_ENV = 'production';
  assert(useRunner());
  await assert.rejects(assertWebIsolation());
  env(t, 'DOCKER_HOST', 'unix:///run/docker.sock');
  await assert.rejects(assertWebIsolation(), /Docker/);
  assert(sandboxFlags.includes('--security-opt=seccomp=/etc/proof/chromium-seccomp.json'));
  assert(
    sandboxFlags.includes('--cap-drop=ALL') && sandboxFlags.includes('--security-opt=no-new-privileges'),
  );
  assert(sandboxFlags.every((flag) => !/privileged|unconfined|cap-add|--mount|--volume|--env/.test(flag)));
});

test('the worker refuses unsafe directories and existing files, the client refuses aliases and permissive sockets', async (t) => {
  const { dir, path } = await fixture(t);
  for (const bad of ['relative', '', '/run/docker.sock', '/x/../t', '/x/\0', '/' + 'a'.repeat(100)])
    assert.throws(() => socketPath(bad));
  await chmod(dir, 0o770);
  await assert.rejects(startRunner(path, fake));
  await chmod(dir, 0o700);
  await writeFile(path, 'preserve');
  await assert.rejects(startRunner(path, fake));
  await assert.rejects(connectRunner());
  assert.equal(await readFile(path, 'utf8'), 'preserve');
  await rm(path);
  const runner = await startRunner(path, fake);
  try {
    assert.equal((await lstat(path)).mode & 0o777, 0o660);
    await assert.rejects(startRunner(path, fake));
    const alias = join(dir, 'alias');
    await symlink(path, alias);
    process.env.PROOF_RUNNER_SOCKET = alias;
    await assert.rejects(connectRunner());
    process.env.PROOF_RUNNER_SOCKET = path;
    await chmod(path, 0o666);
    await assert.rejects(connectRunner());
    await chmod(path, 0o660);
    process.env.NODE_ENV = 'production';
    await assert.rejects(connectRunner(), /独立账户/);
  } finally {
    await runner.close();
  }
  await assert.rejects(lstat(path), { code: 'ENOENT' });
});

test('bounded RPC rechecks HTML, preserves diagnostics and typed media, and serializes expensive jobs', async (t) => {
  const { path } = await fixture(t);
  const runner = await startRunner(path, {
    ...fake,
    async build(request) {
      if (request.timeoutMs === 2) throw new BuildError('compile_failed', 'src/App.tsx:1:1 无效');
      if (request.timeoutMs === 3) throw new Error('private docker diagnostic');
      if (request.timeoutMs === 4) return { html: 'truncated', digest };
      return fake.build();
    },
  });
  try {
    assert.equal(await isBuilderReady(), true);
    assert.equal(await verifierReady(), false);
    const built = await buildApp({ files });
    assert.deepEqual(built, { html, digest });
    assert(Object.isFrozen(built));
    await assert.rejects(buildApp({ files, timeoutMs: 2 }), { code: 'compile_failed', message: /^src\/App/ });
    await assert.rejects(buildApp({ files, timeoutMs: 3 }), (error) => {
      assert(error instanceof BuildError && error.code === 'executor_unavailable');
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    await assert.rejects(buildApp({ files, timeoutMs: 4 }), { code: 'executor_unavailable' });
    const session = await openVerifier(html, new AbortController().signal);
    await assert.rejects(buildApp({ files }), { code: 'executor_unavailable' });
    await assert.rejects(session.act({ kind: 'click', id: 'e1' }), { code: 'target' });
    assert.deepEqual(await session.observe(), observation);
    for (let i = 0; i < 12; i++)
      assert.deepEqual(await session.checkpoint!(), {
        observation,
        screenshot: frameHeader(960, 800),
        sensitive: true,
      });
    await assert.rejects(session.checkpoint!(), { code: 'limit' });
    assert.deepEqual(await session.act({ kind: 'observe' }), { observation, screenshot, atMs: 300 });
    assert.equal((await session.act({ kind: 'click', id: 'e2' })).sensitive, true);
    const [desktop, mobile] = await session.visual!();
    assert.equal(desktop.view, 'desktop');
    assert.equal(desktop.screenshot.readUInt32BE(16), 1440);
    assert.equal(mobile.view, 'mobile');
    assert.equal(mobile.sensitive, true);
    assert.equal(mobile.issues[0].kind, 'overflow');
    assert.doesNotMatch(mobile.issues[0].detail, /ignore page text/);
    assert.deepEqual(mobile.issues[0].box, { x: 500, y: 100, w: 500, h: 80 });
    await assert.rejects(session.visual!(), { code: 'limit' });
    assert.deepEqual(await session.finish(), { video, durationMs: 1500 });
    await assert.rejects(session.observe(), { code: 'session' });
    const next = await openVerifier(html, new AbortController().signal);
    await Promise.all([next.close(), next.close()]);
    assert.equal((await buildApp({ files })).digest, digest);
    const peer = await connectRunner();
    assert.deepEqual(await peer.request({ op: 'start', html }, 1024, 1000), { ready: true });
    assert.deepEqual(
      await peer.request(
        { op: 'act', action: { kind: 'click', id: 'e2', url: 'https://example.invalid' } },
        1024,
        1000,
      ),
      { error: 'invalid' },
    );
    peer.close();
    const invalidView = await connectRunner();
    assert.deepEqual(await invalidView.request({ op: 'start', html }, 1024, 1000), { ready: true });
    assert.deepEqual(
      await invalidView.request({ op: 'visual', width: 9000, url: 'https://example.invalid' }, 1024, 1000),
      { error: 'invalid' },
    );
    invalidView.close();
    const invalidCheckpoint = await connectRunner();
    assert.deepEqual(await invalidCheckpoint.request({ op: 'start', html }, 1024, 1000), { ready: true });
    assert.deepEqual(await invalidCheckpoint.request({ op: 'checkpoint', mask: false }, 1024, 1000), {
      error: 'invalid',
    });
    invalidCheckpoint.close();
  } finally {
    await runner.close();
  }
});

test('raw clients cannot select an image, command, URL, mount, sandbox setting or a second operation', async (t) => {
  const { path } = await fixture(t);
  // Real validators run in the worker even when this peer bypasses the web client.
  const runner = await startRunner(path);
  try {
    const build = { op: 'build', files, timeoutMs: 5000 };
    const start = { op: 'start', html };
    for (const request of [
      { ...build, image: 'custom' },
      { ...build, args: ['--privileged'] },
      { ...build, timeoutMs: 60001 },
      { ...build, mount: '/run/docker.sock' },
      { ...start, sandbox: false },
      { ...start, url: 'file:///' },
      { op: 'exec', command: 'id' },
      { op: 'ready', target: 'custom' },
      { op: 'observe' },
    ]) {
      const peer = await connectRunner();
      assert.deepEqual(await peer.request(request, 1024, 1000), { error: 'invalid' });
      peer.close();
    }
    const peer = await connectRunner();
    assert.equal(
      (
        (await peer.request({ ...build, files: { ...files, '../escape': 'x' } }, 1024, 1000)) as {
          error: string;
        }
      ).error,
      'invalid_source',
    );
    peer.close();
    const wide = await connectRunner();
    assert.deepEqual(await wide.request({ op: 'start', html: '茶'.repeat(700_000) }, 1024, 1000), {
      error: 'limit',
    });
    wide.close();
    for (const bytes of ['{}\n{}\n', 'x'.repeat(4 * 1024 * 1024 + 4097)]) {
      const sock = createConnection(path);
      const link = channel(sock);
      const reply = link.read(1024, 3000);
      sock.write(bytes);
      await assert.rejects(reply);
    }
  } finally {
    await runner.close();
  }
});

test('client abort and runner shutdown cancel outstanding work and wait for teardown', async (t) => {
  const { path } = await fixture(t);
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let closed = false;
  const runner = await startRunner(path, {
    ...fake,
    async build({ signal }) {
      started.resolve();
      await new Promise<void>((resolve) =>
        signal!.addEventListener('abort', () => resolve(), { once: true }),
      );
      cancelled.resolve();
      throw new BuildError('cancelled', '已取消');
    },
    async open() {
      return {
        ...(await fake.open()),
        async close() {
          closed = true;
        },
      };
    },
  });
  const ctrl = new AbortController();
  const build = buildApp({ files, signal: ctrl.signal });
  await started.promise;
  ctrl.abort();
  await assert.rejects(build, { code: 'cancelled' });
  await cancelled.promise;
  const session = await openVerifier(html, new AbortController().signal);
  await runner.close();
  assert.equal(closed, true);
  await assert.rejects(session.observe(), { code: 'session' });
  assert.equal(await isBuilderReady(), false);
});
