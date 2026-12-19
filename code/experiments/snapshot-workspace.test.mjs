// Run with: node --test experiments/snapshot-workspace.test.mjs
// Local experiment. Source files are real, version metadata is in memory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync, gunzipSync } from 'node:zlib';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'proof-versions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, 'snapshots');
  mkdirSync(store);
  const versions = [];
  let active = null;
  const path = hash => join(store, hash + '.json.gz');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');

  // The fixture contains only flat, UTF-8 source files created by this test.
  function save(dir) {
    const files = readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name), 'utf8')]);
    const bytes = gzipSync(JSON.stringify(files));
    const hash = digest(bytes);
    if (!existsSync(path(hash))) writeFileSync(path(hash), bytes, { flag: 'wx', mode: 0o400 });
    return hash;
  }

  function read(version) {
    const bytes = readFileSync(path(version.hash));
    assert.equal(digest(bytes), version.hash);
    return Object.fromEntries(JSON.parse(gunzipSync(bytes)));
  }

  function append(base, hash) {
    const version = Object.freeze({ id: versions.length + 1, base: base?.id, hash });
    versions.push(version);
    return version;
  }

  function start(base = versions.at(-1)) {
    assert.equal(active, null, 'Another task is running');
    const dir = mkdtempSync(join(root, 'run-'));
    const write = (name, text) => {
      assert.match(name, /^[a-zA-Z0-9_-]+\.(tsx|css)$/);
      writeFileSync(join(dir, name), text);
    };
    if (base) for (const [name, text] of Object.entries(read(base))) write(name, text);
    active = { dir, base, write };
    return active;
  }

  function finish(run, cancel = false) {
    if (active !== run) return null; // Reject late results, including duplicate completions.
    try {
      return cancel ? null : append(run.base, save(run.dir));
    } finally {
      active = null;
      rmSync(run.dir, { recursive: true, force: true });
    }
  }

  function restore(base) {
    assert.equal(active, null);
    return append(base, base.hash);
  }

  const initial = start();
  initial.write('App.tsx', 'export const discount = 0');
  initial.write('theme.css', 'body { color: brown }');
  const v1 = finish(initial);
  return { versions, start, finish, restore, read, published: v1, blobs: () => readdirSync(store) };
}

test('two repair attempts use the same workspace and commit a single version', t => {
  const p = project(t);
  const [v1] = p.versions;
  const original = p.read(v1);
  const run = p.start();
  run.write('App.tsx', 'export const discount = 18');
  run.write('App.tsx', 'export const discount = 80');
  run.write('App.tsx', 'export const discount = 8');
  assert.deepEqual(p.read(v1), original);
  assert.deepEqual(p.versions, [v1]);
  const v2 = p.finish(run);
  assert.equal(p.finish(run), null);
  assert.equal(existsSync(run.dir), false);
  assert.deepEqual(p.versions, [v1, v2]);
  assert.deepEqual(p.read(v2), { ...original, 'App.tsx': 'export const discount = 8' });
  assert.deepEqual(p.read(v1), original);
  assert.equal(p.published, v1);
});

test('editing an older version forks its contents and restoring it reuses its snapshot', t => {
  const p = project(t);
  const [v1] = p.versions;
  const second = p.start();
  second.write('App.tsx', 'export const discount = 8');
  const v2 = p.finish(second);
  p.published = v2;
  const fork = p.start(v1);
  fork.write('theme.css', 'body { color: red }');
  const v3 = p.finish(fork);
  assert.equal(v3.base, v1.id);
  assert.deepEqual(p.read(v3), { ...p.read(v1), 'theme.css': 'body { color: red }' });
  const before = p.blobs();
  const v4 = p.restore(v1);
  assert.equal(v4.hash, v1.hash);
  assert.deepEqual(p.blobs(), before);
  assert.deepEqual(p.versions, [v1, v2, v3, v4]);
  assert.equal(p.read(v2)['App.tsx'], 'export const discount = 8');
  assert.equal(p.published, v2);
});

test('cancellation removes staged edits and stale results cannot commit over a new run', t => {
  const p = project(t);
  const [v1] = p.versions;
  const old = p.start();
  old.write('App.tsx', 'cancelled');
  assert.throws(() => p.start(), /Another task/);
  p.finish(old, true);
  assert.equal(existsSync(old.dir), false);
  const next = p.start();
  assert.equal(p.finish(old), null);
  assert.deepEqual(p.versions, [v1]);
  assert.equal(p.blobs().length, 1);
  next.write('theme.css', 'body { color: green }');
  const approved = p.finish(next);
  assert.equal(p.read(approved)['App.tsx'], p.read(v1)['App.tsx']);
  assert.equal(p.published, v1);
});
