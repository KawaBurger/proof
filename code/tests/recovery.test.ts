import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

// Unit checks use neither a live database nor the user's Docker or age setup.
const python = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
const skip = python.status !== 0 || process.platform === 'win32';
const secret = 'synthetic-private-content';
const sha = (data: string) => createHash('sha256').update(data).digest('hex');

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'proof-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => {
    const result = spawnSync(python.stdout.trim(), ['-B', ...args], {
      encoding: 'utf8',
      env: { HOME: dir, PATH: dir, TMPDIR: dir, PGHOST: dir, DATABASE_URL: secret, DEEPSEEK_API_KEY: secret },
    });
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
    assert.doesNotMatch(result.stderr, /Traceback/);
    return result;
  };
  return { dir, run };
}

test('backup and restore protect the entire checkout, including files outside code/', { skip }, (t) => {
  const { dir, run } = sandbox(t);
  const checkout = join(dir, 'source');
  const docs = join(checkout, 'docs');
  const scripts = join(checkout, 'code', 'scripts');
  mkdirSync(docs, { recursive: true });
  mkdirSync(scripts, { recursive: true });
  for (const file of ['backup.py', 'restore.py', 'recovery.py']) {
    writeFileSync(join(scripts, file), readFileSync(join('scripts', file)));
  }
  const output = join(checkout, 'copy.age');
  const backup = run(join(scripts, 'backup.py'), '--offline', '--recipient', 'age1' + 'a'.repeat(58),
    '--output', output);
  assert.match(backup.stderr, /仓库和构建目录外/);
  assert.equal(existsSync(output), false);
  const restore = (builds: string, key: string) => run(join(scripts, 'restore.py'),
    '--database', 'proof_restore_test', '--builds', builds, '--input', output,
    '--identity', key, '--sha256', sha('test'));
  const inside = join(docs, 'new');
  const outside = join(dir, 'new');
  assert.match(restore(inside, join(dir, 'key')).stderr, /全新且独立/);
  assert.match(restore(outside, join(checkout, 'key')).stderr, /私钥放在仓库外/);
  assert.equal(existsSync(inside), false);
  assert.equal(existsSync(outside), false);
});

test('offline backup rejects unknown files, links and changed content without publishing a partial copy', { skip }, (t) => {
  const { dir, run } = sandbox(t);
  const root = join(dir, 'builds');
  const output = join(dir, 'backup.age');
  mkdirSync(root);
  writeFileSync(join(dir, 'pg_dump'), '#!/bin/sh\ntest -z "$DATABASE_URL$DEEPSEEK_API_KEY" && printf PGDMP\n', { mode: 0o700 });
  const args = ['scripts/backup.py', '--builds', root, '--output', output, '--recipient', 'age1' + 'a'.repeat(58)];
  assert.equal(run(...args).status, 2);
  args.push('--offline');
  const env = join(root, '.env');
  writeFileSync(env, secret);
  assert.match(run(...args).stderr, /未知文件/);
  const html = join(root, sha(secret) + '.html');
  rmSync(env);
  writeFileSync(join(dir, '.env'), secret);
  symlinkSync(join(dir, '.env'), html);
  assert.match(run(...args).stderr, /拒绝链接/);
  rmSync(html);
  writeFileSync(html, 'changed');
  assert.match(run(...args).stderr, /摘要与文件名不匹配/);
  assert.equal(existsSync(output), false);
  writeFileSync(output, 'existing');
  assert.match(run(...args).stderr, /新 .age 文件/);
  assert.equal(readFileSync(output, 'utf8'), 'existing');
});

test('restore refuses the live database, an existing directory and corrupt ciphertext before opening PostgreSQL', { skip }, (t) => {
  const { dir, run } = sandbox(t);
  const key = join(dir, 'key');
  const input = join(dir, 'input.age');
  const target = join(dir, 'new');
  writeFileSync(key, secret, { mode: 0o600 });
  writeFileSync(input, 'changed');
  const restore = (db: string, path: string) => run('scripts/restore.py', '--database', db, '--builds', path,
    '--input', input, '--identity', key, '--sha256', sha('original'));
  assert.match(restore('proof', target).stderr, /仅允许新建/);
  assert.match(restore('proof_restore_x', dir).stderr, /全新且独立/);
  assert.match(restore('proof_restore_x', target).stderr, /密文校验失败/);
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(key, 'utf8'), secret);
});

test('restore rejects traversal, absolute paths, links and disguised files in an archive', { skip }, (t) => {
  const { run } = sandbox(t);
  const result = run('-c', `
import os, sys, tarfile
from pathlib import Path
sys.path.insert(0, 'scripts')
from recovery import Failure
from restore import unpack
root = Path(os.environ['TMPDIR'])
for i, name in enumerate(['../exit', str(root/'exit'), 'builds/.env', 'builds/' + 'a'*64 + '.html']):
    dst = root / str(i)
    dst.mkdir()
    bundle = dst / 'input.tar'
    with tarfile.open(bundle, 'w') as tar:
        entry = tarfile.TarInfo(name)
        if i == 3:
            entry.type = tarfile.SYMTYPE
            entry.linkname = str(root/'exit')
        tar.addfile(entry)
    try:
        unpack(bundle, dst)
    except Failure:
        continue
    sys.exit('unexpected entry accepted')
assert not (root / 'exit').exists()
  `);
  assert.equal(result.status, 0, result.stderr);
});
