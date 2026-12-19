import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { encodeSources, snapshots } from '../server/snapshots.js';

const files = {
  'src/style.css': 'main {color: green}',
  'src/App.tsx': 'export default () => <main>周末咖啡摊</main>',
};
const hash = (data: string) => createHash('sha256').update(data).digest('hex');
async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'proof-sources-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: snapshots(root) };
}

test('concurrent saves converge and each read produces an independent editable copy', async (t) => {
  const { root, store } = await workspace(t);
  const reordered = Object.fromEntries(Object.entries(files).reverse());
  const digests = await Promise.all([store.save(files), store.save(reordered), store.save(files)]);
  const digest = hash(JSON.stringify(reordered));
  assert.deepEqual(digests, [digest, digest, digest]);
  assert.deepEqual(await readdir(root), [digest + '.json']);
  assert.equal((await stat(join(root, digest + '.json'))).mode & 0o777, 0o400);
  const copy = await store.read(digest);
  copy['src/style.css'] = 'main {color: red}';
  const next = await store.save(copy);
  assert.notEqual(next, digest);
  assert.deepEqual(await snapshots(root).read(digest), files);
  assert.deepEqual(await store.read(next), copy);
});

test('source snapshots constrain file names, types, counts and canonical wire size', async (t) => {
  const { root, store } = await workspace(t);
  for (const path of [
    'src/../.env',
    '../App.tsx',
    '/src/X.ts',
    'src/a\\b.css',
    'src/node_modules/mod.ts',
    'src/x.js',
    'src/a.ts\0',
    'src/' + 'a'.repeat(155) + '.ts',
  ]) {
    await assert.rejects(store.save({ ...files, [path]: '' }));
  }
  for (const value of ['\0', '\n'.repeat(530_000), '茶'.repeat(350_000)]) {
    await assert.rejects(store.save({ ...files, 'src/large.ts': value }));
  }
  const many = Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['src/n' + i + '.tsx', '']));
  await assert.rejects(store.save({ ...files, ...many }));
  assert.equal(encodeSources({}, { partial: true }), '{}');
  assert.throws(() => encodeSources({ 'src/../x.ts': '' }, { partial: true }));
  await assert.rejects(store.save({}));
  await assert.rejects(store.save({ ...files, 'src/o.ts': null } as unknown as Record<string, string>));
  assert.deepEqual(await readdir(root), []);
});

test('reload and deduplication fail closed for corrupted files, unsafe paths and symlinks', async (t) => {
  const { root, store } = await workspace(t);
  const digest = await store.save(files);
  const path = join(root, digest + '.json');
  await assert.rejects(store.read('../' + digest));
  await chmod(path, 0o600);
  await assert.rejects(store.read(digest));
  await writeFile(path, '{}');
  await chmod(path, 0o400);
  await assert.rejects(store.read(digest));
  await assert.rejects(store.save(files));
  const tampered = JSON.stringify({ ...files, '../outside.ts': '' });
  const bad = hash(tampered);
  await writeFile(join(root, bad + '.json'), tampered, { mode: 0o400 });
  await assert.rejects(store.read(bad));
  const valid = encodeSources({ ...files, 'src/other.ts': '' });
  await writeFile(join(root, 'elsewhere'), valid, { mode: 0o400 });
  await symlink('elsewhere', join(root, hash(valid) + '.json'));
  await assert.rejects(store.read(hash(valid)));
  await assert.rejects(store.save(JSON.parse(valid)));
  const alias = join(root, 'alias');
  await symlink(root, alias);
  await assert.rejects(snapshots(alias).save({ ...files, 'src/alias.ts': '' }));
  assert.equal(
    (await readdir(root)).some((name) => name.startsWith('.')),
    false,
  );
});
