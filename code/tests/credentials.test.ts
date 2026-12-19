import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import type { Pool } from 'pg';
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { navigator, planner } from '../server/acceptance/agent.js';
import { freeze, shopChecks } from '../server/acceptance/checks.js';
import { createWorkspace } from '../server/agent/workspace.js';
import { artifacts } from '../server/artifacts.js';
import { containsProviderKey, redactProviderKeys } from '../server/credentials.js';
import { generateQwenImage, searchPixabay } from '../server/images/providers.js';
import { snapshots } from '../server/snapshots.js';
import { loadConfig } from '../server/config.js';
import { appendProgress, failRun } from '../server/db/index.js';
import { startStudio } from '../server/http.js';

// Deliberately short segments: checking only the text up to the first dot
// would either miss the credential or leave its last segments exposed.
const fake = 'sk-' + ['ab12', 'CD_34', 'ef-56', 'suffix'].join('.');
const digest = (source: string) => createHash('sha256').update(source).digest('hex');
const ctx = { signal: new AbortController().signal, usage: async () => {} };

test('redaction removes all dotted segments without matching ordinary words, CSS or short labels', () => {
  const plain = 'sk-' + 'X'.repeat(30);
  const label = 'task-list-item-completed mask-position-placeholder desk-calendar-header sk-demo.1';
  assert.equal(containsProviderKey(label), false);
  assert.equal(redactProviderKeys(label), label);
  for (const key of [fake, fake.toUpperCase(), plain]) {
    for (const input of ['输入' + key, 'Bearer ' + key, JSON.stringify('换行\n' + key)]) {
      assert.ok(containsProviderKey(input));
      assert.ok(!redactProviderKeys(input).includes(key));
    }
  }
  assert.equal(redactProviderKeys('A ' + fake + '。B ' + plain + '.'), 'A [密钥已隐藏]。B [密钥已隐藏].');
});

test('rejecting a credential assembled by an edit is atomic and never echoes its value', async () => {
  const path = 'src/App.tsx';
  const code = 'export default () => <main className="task-list-item-completed">sk-ab12</main>';
  const work = createWorkspace({ [path]: code }, ctx.signal);
  const revision = work.revision();
  const edit = work.tools.find((t) => t.name === 'edit_files')!;
  await assert.rejects(
    edit.execute('call', {
      revision,
      files: [
        { path: 'src/other.ts', content: 'export const safe = true;' },
        { path, oldText: '</main>', content: fake.slice('sk-ab12'.length) + '</main>' },
      ],
    }),
    (error) => error instanceof Error && !error.message.includes('suffix'),
  );
  assert.equal(work.revision(), revision);
  assert.deepEqual(work.files(), { [path]: code });
});

test('unsafe sources and HTML cannot be saved or reloaded, even with matching content digests', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'proof-credential-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const sources = snapshots(root);
  const pages = artifacts(root);
  const files = { 'src/App.tsx': 'export default () => <p>' + fake + '</p>' };
  const html = '<!doctype html><p>' + fake + '</p>';
  await assert.rejects(sources.save(files), /密钥/);
  await assert.rejects(pages.save({ html, digest: digest(html) }));
  assert.deepEqual(await readdir(root), []);
  const json = JSON.stringify(files);
  await writeFile(join(root, digest(json) + '.json'), json, { mode: 0o400 });
  await writeFile(join(root, digest(html) + '.html'), html, { mode: 0o400 });
  await assert.rejects(sources.read(digest(json)));
  await assert.rejects(pages.read(digest(html)));
});

test('a fake model cannot return a key in answers, clarification choices, checks or browser fill values', async () => {
  const mock = createFauxCore({});
  const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
  let seen = '';
  mock.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages);
      return call('answer_question', { text: '结果为 ' + fake });
    },
    call('ask_user', { text: '请选择', choices: [fake] }),
    call('act_on_page', { kind: 'fill', id: 'e1', value: fake, more: false }),
  ]);
  const plan = planner(mock.streamSimple);
  const brief = { prompt: '请展示订单', history: ['原有记录\n' + fake], initial: {} };
  await assert.rejects(plan(brief, ctx), /疑似密钥/);
  assert.ok(!seen.includes('suffix'));
  assert.ok(seen.includes('[密钥已隐藏]'));
  await assert.rejects(plan(brief, ctx), /疑似密钥/);
  await assert.rejects(
    navigator(mock.streamSimple)(
      shopChecks()[0],
      {
        text: '姓名',
        controls: [{ id: 'e1', role: 'textbox', name: '姓名' }],
      },
      [],
      ctx,
    ),
    /疑似密钥/,
  );
  assert.throws(() => freeze([{ action: '查看', target: '标题', comparison: 'text', expected: fake }]));
});

test('the image providers block dotted credentials before any network request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('network prohibited');
  });
  await assert.rejects(generateQwenImage({ apiKey: 'fake', prompt: '画图 ' + fake, ratio: '1:1' }), {
    confirmedFailure: true,
  });
  await assert.rejects(searchPixabay({ apiKey: 'fake', query: fake }));
  assert.equal(fetch.mock.callCount(), 0);
});

// Test the actual HTTP validators and SQL arguments without accessing any
// configured database. startStudio's initial recovery scan sees no stale runs.
function captureSql() {
  const calls: unknown[][] = [];
  const query = async (sql: string, args: unknown[] = []) => {
    calls.push(args);
    return {
      rows:
        /UPDATE runs/.test(sql) && !sql.includes('interrupted')
          ? [{ id: randomUUID(), projectId: randomUUID() }]
          : [],
    };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
  return { pool, calls };
}

test('progress, errors and event data are redacted before any SQL write', async () => {
  const { pool, calls } = captureSql();
  const id = randomUUID();
  assert.ok(await appendProgress(pool, id, '进度 ' + fake));
  assert.ok(await failRun(pool, id, '错误 ' + fake));
  const saved = JSON.stringify(calls);
  assert.ok(!saved.includes('suffix'));
  assert.ok(saved.includes('进度 [密钥已隐藏]'));
  assert.ok(saved.includes('错误 [密钥已隐藏]'));
});

test('HTTP refuses a pasted key before persisting a name, prompt, clarification or design comment', async (t) => {
  const { pool, calls } = captureSql();
  const server = await startStudio(pool, { ...loadConfig({}), apiPort: 0, previewPort: 0 });
  t.after(() => server.close());
  calls.length = 0;
  const base = '/projects/' + randomUUID();
  const run = base + '/runs/' + randomUUID();
  for (const [path, body] of [
    ['/projects', { name: fake }],
    [base + '/runs', { prompt: fake, baseBuildId: null }],
    [run + '/answer', { answer: fake }],
    [run + '/design', { batch: randomUUID(), action: 'auto', feedback: fake }],
  ] as const) {
    const response = await fetch(server.url + '/api' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + 'x'.repeat(43) },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400);
    assert.ok(!(await response.text()).includes('suffix'));
  }
  assert.equal(calls.length, 0);
});
