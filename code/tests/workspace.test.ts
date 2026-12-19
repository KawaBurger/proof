import assert from 'node:assert/strict';
import test from 'node:test';
import { validateToolCall } from '@earendil-works/pi-ai';
import { createWorkspace } from '../server/agent/workspace.js';

const entry = 'src/App.tsx';
const css = 'src/layout/colors.css';
const original = { [entry]: 'export default () => <p>拿铁 26</p>', [css]: '.item { color: red }' };

function fixture(initial: Record<string, string> = original) {
  const controller = new AbortController();
  const workspace = createWorkspace(initial, controller.signal);
  async function invoke(name: string, args: unknown, signal?: AbortSignal) {
    const tool = workspace.tools.find((tool) => tool.name === name)!;
    const { content, details } = await tool.execute('test', args, signal);
    const part = content[0];
    assert.equal(part.type, 'text');
    assert.equal(part.text.split('\n')[0], 'revision=' + workspace.revision());
    assert.equal(details.revision, workspace.revision());
    return part.text;
  }
  const edit = (files: unknown[], revision = workspace.revision()) =>
    invoke('edit_files', { revision, files });
  return { ...workspace, controller, invoke, edit };
}

test('Pi exposes only the scoped tools and accepts a multi-file edit from an empty project', async () => {
  const w = fixture({});
  assert.deepEqual(w.tools.map((tool) => tool.name).sort(), ['edit_files', 'grep', 'ls', 'read']);
  assert.match(await w.invoke('ls', {}), /^revision=[a-f0-9]{16}\n\(empty\)$/);
  const args = validateToolCall(w.tools, {
    type: 'toolCall',
    id: 'call1',
    name: 'edit_files',
    arguments: {
      revision: w.revision(),
      files: Object.entries(original).map(([path, content]) => ({ path, content })),
    },
  });
  await w.invoke('edit_files', args);
  assert.equal(w.edits(), 1);
  assert.deepEqual(w.files(), original);
  assert.match(await w.invoke('ls', {}), /\nsrc\/$/);
  assert.match(await w.invoke('ls', { path: 'src' }), /\nApp.tsx\nlayout\/$/);
  assert.match(await w.invoke('ls', { path: 'src/layout/' }), /\ncolors.css$/);
  assert.match(await w.invoke('read', { path: entry }), /digest=[a-f0-9]{16}.*\n.*拿铁 26/);
  assert.match(await w.invoke('grep', { query: 'color', path: 'src/layout' }), /colors.css:1:.item/);
  assert.match(await w.invoke('grep', { query: '拿铁', path: css }), /no matches/);
  assert.match(await w.invoke('grep', { query: '.*' }), /no matches/);
});

test('workspace never aliases the selected snapshot, sibling task, or returned file objects', async () => {
  const source = { ...original };
  const w = fixture(source);
  const other = fixture(source);
  source[entry] = 'changed externally';
  w.files()[entry] = 'changed by the caller';
  assert.deepEqual(w.files(), original);
  await w.edit([
    { path: entry, oldText: '拿铁 26', content: '燕麦拿铁 25' },
    { path: entry, oldText: '拿铁 25', content: '拿铁 $&' },
    { path: css, remove: true },
  ]);
  assert.deepEqual(w.files(), { [entry]: 'export default () => <p>燕麦拿铁 $&</p>' });
  assert.deepEqual(other.files(), original);
  await w.edit([{ path: entry, content: 'overwritten' }]);
  assert.equal(w.files()[entry], 'overwritten');
});

test('paths, terminal arguments, configuration, malformed edits and non-text inputs fail closed', async () => {
  const w = fixture();
  for (const name of [
    '..',
    '/src/App.tsx',
    'src/../App.tsx',
    './src/App.tsx',
    'src//App.tsx',
    'src\\App.tsx',
    'src/.hidden/App.tsx',
    'src/node_modules/x.ts',
    'src/App.tsx\0',
    '.env',
    'package.json',
    'src/vite.config.ts',
    'src/x.js',
    'https://example.invalid/app.ts',
    'src/;pwd',
    'src/' + 'a'.repeat(156) + '.ts',
  ]) {
    await assert.rejects(w.invoke('read', { path: name }));
    await assert.rejects(w.invoke('ls', { path: name }));
    await assert.rejects(w.invoke('grep', { path: name, query: 'x' }));
    await assert.rejects(w.edit([{ path: name, content: 'x' }]));
    assert.throws(() => fixture({ [name]: 'x' }));
  }
  await assert.rejects(w.invoke('ls', { command: 'pwd' }));
  await assert.rejects(w.invoke('read', { path: entry, url: 'https://example.invalid' }));
  await assert.rejects(w.invoke('grep', { query: '' }));
  await assert.rejects(w.invoke('edit_files', { files: [{ path: entry, content: 'x' }] }));
  await assert.rejects(w.edit([]));
  for (const bad of [
    { path: entry, remove: true },
    { path: css, remove: true, content: '' },
    { path: css, content: 'a\0b' },
    { path: css, content: 1 },
    { path: css, content: 'x', oldText: '' },
    { path: css, content: 'x', exec: 'cmd' },
    { path: css },
  ]) {
    await assert.rejects(w.edit([bad]));
  }
  assert.deepEqual(w.files(), original);
  assert.equal(w.edits(), 0);
});

test('a bad operation rolls back the entire batch, including earlier valid changes', async () => {
  const w = fixture({ ...original, [entry]: 'aaa' });
  const before = w.files();
  const old = w.revision();
  for (const invalid of [
    { path: entry, oldText: 'aa', content: 'overlapping' },
    { path: entry, oldText: 'absent', content: 'missing' },
    { path: 'src/missing.tsx', remove: true },
    { path: '../wrong.ts', content: 'outside' },
  ]) {
    await assert.rejects(w.edit([{ path: css, remove: true }, invalid]));
    assert.deepEqual(w.files(), before);
    assert.equal(w.revision(), old);
    assert.equal(w.edits(), 0);
  }
});

test('only one writer wins and restoring previous text does not revive its old revision', async () => {
  const w = fixture();
  const old = w.revision();
  const attempts = await Promise.allSettled(
    ['one', 'two'].map((content) => w.edit([{ path: entry, content }], old)),
  );
  assert.deepEqual(
    attempts.map((result) => result.status),
    ['fulfilled', 'rejected'],
  );
  assert.equal(w.files()[entry], 'one');
  await w.edit([{ path: entry, content: original[entry] }]);
  assert.notEqual(w.revision(), old);
  await assert.rejects(w.edit([{ path: entry, content: 'late' }], old), /revision/);
  assert.equal(w.edits(), 2);
  assert.deepEqual(w.files(), original);
});

test('per-call cancellation and run cancellation revoke captured tool references', async () => {
  const w = fixture();
  const args = { revision: w.revision(), files: [{ path: entry, content: 'x' }] };
  await assert.rejects(w.invoke('edit_files', args, AbortSignal.abort()), { name: 'AbortError' });
  await w.invoke('ls', {});
  const captured = w.tools.map((tool) => tool.execute);
  w.controller.abort();
  for (const execute of captured) await assert.rejects(execute('late', args), { name: 'AbortError' });
  assert.deepEqual(w.files(), original);
  assert.equal(w.edits(), 0);
});

test('workspace enforces UTF-8, escaped payload, file count and edit limits atomically', async () => {
  const w = fixture();
  for (const content of ['茶'.repeat(350_000), '\n'.repeat(530_000)]) {
    await assert.rejects(w.edit([{ path: entry, content }]), /1 MiB/);
  }
  const files = Array.from({ length: 63 }, (_, i) => ({ path: 'src/part' + i + '.ts', content: '' }));
  await assert.rejects(w.edit(files), /64/);
  assert.deepEqual(w.files(), original);
  for (let i = 0; i < 8; i++) await w.edit([{ path: entry, content: String(i) }]);
  await assert.rejects(w.edit([{ path: entry, content: 'too late' }]), /8/);
  assert.equal(w.files()[entry], '7');
  assert.equal(w.edits(), 8);
});

test('read and literal search bound results and support focused follow-up reads', async () => {
  const w = fixture({ [entry]: 'prefix\n' + 'needle\n'.repeat(45) + 'a'.repeat(20_000) + 'end' });
  const read = (startLine: number, endLine: number) => w.invoke('read', { path: entry, startLine, endLine });
  assert.match(await read(2, 3), /lines=2-3\/47\nneedle\nneedle$/);
  await assert.rejects(read(4, 1));
  await assert.rejects(read(0, 2));
  await assert.rejects(read(50, 100));
  const full = await w.invoke('read', { path: entry });
  assert.match(full, /\[已截断\]$/);
  assert.ok(full.length < 16_100);
  const matches = await w.invoke('grep', { query: 'needle' });
  assert.equal(matches.match(/:needle/g)?.length, 40);
  assert.match(matches, /\[已截断\]$/);
  assert.match(await w.invoke('grep', { query: 'end' }), /:47:a{60}end$/);
});
