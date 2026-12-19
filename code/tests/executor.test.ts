import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  buildApp,
  BuildError,
  BUILDER_IMAGE,
  isBuilderReady,
  isolationFlags,
} from '../server/executor/index.js';

const docker = {
  skip: process.env.PROOF_TEST_DOCKER !== '1' && 'Set PROOF_TEST_DOCKER=1 after building the image.',
};
const files = { 'src/App.tsx': 'export default function App() {return <main>Proof</main>}' };
const hasCode = (code: BuildError['code']) => (err: unknown) =>
  err instanceof BuildError && err.code === code;

test('invalid paths, configuration, excessive input and a missing entry fail before Docker', async () => {
  for (const path of [
    '../App.tsx',
    '/src/a.ts',
    'src/x/../foo.ts',
    'src/.hidden.ts',
    'src/node_modules/x.ts',
    'src/test.js',
    'src/styles.css\0',
    'package.json',
    'src/a\\b.css',
    'tsconfig.json',
  ]) {
    await assert.rejects(buildApp({ files: { ...files, [path]: '' } }), hasCode('invalid_source'));
  }
  await assert.rejects(buildApp({ files: {} }), hasCode('invalid_source'));
  await assert.rejects(
    buildApp({ files: { ...files, 'src/x.ts': 'x'.repeat(1024 * 1024) } }),
    hasCode('invalid_source'),
  );
  const many = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['src/x' + i + '.ts', '']));
  await assert.rejects(buildApp({ files: { ...files, ...many } }), hasCode('invalid_source'));
  await assert.rejects(buildApp({ files, timeoutMs: Infinity }), hasCode('invalid_source'));
});

test('an already cancelled request does not start Docker', async () => {
  await assert.rejects(buildApp({ files, signal: AbortSignal.abort() }), hasCode('cancelled'));
});

test(
  'the locked offline image builds reproducible coffee HTML and caps expanded output',
  docker,
  async () => {
    assert.ok(await isBuilderReady(), 'Run npm run builder:build first');
    const project = {
      'src/App.tsx': await readFile(new URL('../fixtures/coffee/App.tsx', import.meta.url), 'utf8'),
      'src/style.css': await readFile(new URL('../fixtures/coffee/style.css', import.meta.url), 'utf8'),
    };
    const first = await buildApp({ files: project });
    const second = await buildApp({ files: project });
    assert.equal(first.digest, createHash('sha256').update(first.html).digest('hex'));
    assert.equal(first.digest, second.digest);
    assert.ok(Object.isFrozen(first));
    // esbuild may encode non-ASCII text as Unicode escapes.
    assert.ok(first.html.includes('Oat Latte'));
    assert.ok(/<style>[^<]+<\/style>/.test(first.html));
    assert.ok(!/<script\s+src|<link\s+rel="stylesheet"/.test(first.html));
    // UTF-8 source fits the 1 MiB request but Unicode escapes expand the JS past 2 MiB.
    const large = 'export default () => <div>' + '茶'.repeat(330_000) + '</div>';
    await assert.rejects(buildApp({ files: { 'src/App.tsx': large } }), hasCode('output_limit'));
  },
);

test('diagnostics identify the source and block disallowed dependency and file imports', docker, async () => {
  for (const [path, source] of [
    ['src/App.tsx', 'export default function App( {'],
    ['src/App.tsx', 'import fs from "node:fs";'],
    ['src/App.tsx', 'import "/etc/passwd";'],
    ['src/App.tsx', 'import "../../build.mjs";'],
    ['src/App.tsx', 'import "https://example.invalid/library.js";'],
    ['src/App.tsx', 'import(window.dynamicPath);'],
    ['src/style.css', '@import "https://example.invalid/remote.css";'],
  ] as const) {
    const project = {
      'src/App.tsx': 'import "./style.css"; ' + files['src/App.tsx'],
      'src/style.css': '',
      [path]: source,
    };
    await assert.rejects(buildApp({ files: project }), (err: unknown) => {
      assert.ok(err instanceof BuildError);
      assert.equal(err.code, 'compile_failed');
      assert.ok(err.message.startsWith(path + ':1:'), err.message);
      assert.doesNotMatch(err.message, /example\.invalid|\/etc\/passwd|\/opt\/proof/);
      return true;
    });
  }
});

test('project code is bundled without running it or forwarding host secret values', docker, async () => {
  const secret = randomUUID();
  process.env.PROOF_EXECUTOR_TEST_SECRET = secret;
  try {
    const { html } = await buildApp({
      files: {
        'src/App.tsx':
          'import {title} from "./title"; throw new Error("never run during build"); export default () => <div>{title}</div>',
        'src/title.ts': 'export const title = process.env.PROOF_EXECUTOR_TEST_SECRET',
      },
    });
    assert.ok(html.includes('never run during build'));
    assert.ok(!html.includes(secret));
  } finally {
    delete process.env.PROOF_EXECUTOR_TEST_SECRET;
  }
});

test('the same container policy blocks root writes, network access and host credentials', docker, () => {
  // Probe the isolation policy with fixed, trusted test code. No user script is executed.
  const probe = `
    const fs = require('node:fs'), os = require('node:os'), net = require('node:net');
    const status = fs.readFileSync('/proc/self/status', 'utf8');
    const result = {
      uid: process.getuid(), interfaces: Object.keys(os.networkInterfaces()),
      secret: Boolean(process.env.PROOF_EXECUTOR_TEST_SECRET),
      socket: fs.existsSync('/var/run/docker.sock'),
      noCapabilities: /CapEff:\\s+0+\\n/.test(status),
      noNewPrivs: /NoNewPrivs:\\s+1/.test(status),
    };
    try { fs.writeFileSync('/opt/proof/node_modules/probe', 'test'); }
    catch (err) { result.writeError = err.code; }
    const socket = net.connect(443, '192.0.2.1');
    socket.on('error', (err) => console.log(JSON.stringify({...result, networkError: err.code})));
  `;
  const raw = execFileSync(
    'docker',
    ['run', '--rm', ...isolationFlags, '--entrypoint=node', BUILDER_IMAGE, '-e', probe],
    { encoding: 'utf8', env: { ...process.env, PROOF_EXECUTOR_TEST_SECRET: randomUUID() }, timeout: 10_000 },
  );
  const state = JSON.parse(raw);
  assert.equal(state.uid, 1000);
  assert.deepEqual(state.interfaces, ['lo']);
  assert.ok(!state.socket && !state.secret && state.noCapabilities && state.noNewPrivs);
  assert.ok(['EROFS', 'EACCES'].includes(state.writeError));
  assert.equal(state.networkError, 'ENETUNREACH');
});

test('deadline and cancellation end the corresponding container', docker, async () => {
  const containers = () =>
    execFileSync('docker', ['ps', '-a', '--filter', 'name=proof-build-', '--format', '{{.ID}}'], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter(Boolean);
  const previous = new Set(containers());
  await assert.rejects(buildApp({ files, timeoutMs: 1 }), hasCode('timeout'));
  const ctrl = new AbortController();
  const job = buildApp({ files, signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(job, hasCode('cancelled'));
  assert.deepEqual(
    containers().filter((id) => !previous.has(id)),
    [],
  );
});
