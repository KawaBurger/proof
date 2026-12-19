// Bundle only the reviewed source manifest. Never recurse through the working tree.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { crc32 } from 'node:zlib';

process.umask(0o077);
const files = readFileSync('deploy/source-files.txt', 'utf8').trim().split('\n');
const local = existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {};
const secrets = [local, process.env].flatMap((vars) =>
  Object.entries(vars)
    .filter(([k, v]) => /^(?:DATABASE_URL|POSTGRES_PASSWORD|.*_API_KEY)$/.test(k) && v?.length >= 8)
    .map(([, v]) => v),
);
const env = { PATH: process.env.PATH, COPYFILE_DISABLE: '1' };
function check(path, directory = false) {
  const stat = lstatSync(path);
  if (realpathSync(path) !== resolve(path) || !(directory ? stat.isDirectory() : stat.isFile()))
    throw new Error('文件类型或路径不安全');
  return stat;
}

// Permit two known release assets only. Match real chunk boundaries, not
// strings that could occur inside an unrelated file or a block of pixels.
function isTour(data) {
  let movie = false;
  let media = false;
  for (let pos = 0; pos < data.length; ) {
    if (pos + 8 > data.length) return false;
    let size = data.readUInt32BE(pos);
    const type = data.toString('latin1', pos + 4, pos + 8);
    if (pos === 0 && type !== 'ftyp') return false;
    const header = size === 1 ? 16 : 8;
    if (pos + header > data.length) return false;
    if (size === 1) size = Number(data.readBigUInt64BE(pos + 8));
    else if (size === 0) size = data.length - pos;
    if (size < header || pos + size > data.length) return false;
    if (type === 'ftyp' && size < header + 8) return false;
    if (type === 'moov' && size > header) movie = true;
    if (type === 'mdat' && size > header) media = true;
    pos += size;
  }
  return movie && media;
}

function isScreenshot(data) {
  if (data.toString('hex', 0, 8) !== '89504e470d0a1a0a') return false;
  let pixels = false;
  for (let pos = 8; pos + 12 <= data.length; ) {
    const size = data.readUInt32BE(pos);
    const type = data.toString('latin1', pos + 4, pos + 8);
    const end = pos + 8 + size;
    if (end + 4 > data.length || crc32(data.subarray(pos + 4, end)) !== data.readUInt32BE(end)) return false;
    if (pos === 8 && (type !== 'IHDR' || size !== 13 || !data.readUInt32BE(16) || !data.readUInt32BE(20)))
      return false;
    if (type === 'IDAT' && size) pixels = true;
    if (type === 'IEND') return pixels && !size && end + 4 === data.length;
    pos = end + 4;
  }
  return false;
}

const media = new Map([
  ['web/public/demo/proof-tour.mp4', { limit: 32 * 1024 ** 2, valid: isTour }],
  ['media/workbench.png', { limit: 10 * 1024 ** 2, valid: isScreenshot }],
]);
if (new Set(files).size !== files.length || !files.includes('deploy/source-files.txt'))
  throw new Error('请检查发布清单');
for (const f of files) {
  if (
    !/^[a-zA-Z0-9_.][a-zA-Z0-9_./-]*$/.test(f) ||
    f.includes('..') ||
    /(^|\/)(?:private|\.git|\.proof|node_modules|dist)(\/|$)|\.(?:env|key|age|pem|pgpass|log)$/.test(f)
  )
    throw new Error('发布清单含有禁止路径');
  const stat = check(f);
  const asset = media.get(f);
  if (asset && stat.size >= asset.limit) throw new Error('发布媒体过大 ' + f);
  const data = readFileSync(f);
  if (
    secrets.some((s) => data.includes(s)) ||
    (asset ? data.length >= asset.limit || !asset.valid(data) : data.includes(0)) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[a-zA-Z0-9_.-]{28,}|#invite\/[\w-]{43}/.test(
      data.toString(asset ? 'latin1' : 'utf8'),
    )
  )
    throw new Error('发布文件需要检查 ' + f);
}
for (const path of ['.proof', '.proof/releases']) {
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
  check(path, true);
}
const tmp = '.proof/releases/staging-' + process.pid + '.tgz';
try {
  // Keep the developer's machine account and extended attributes out of the archive.
  const version = execFileSync('tar', ['--version'], { env, encoding: 'utf8' });
  const owners = version.includes('bsdtar')
    ? ['--uid', '0', '--gid', '0', '--uname', 'root', '--gname', 'root']
    : ['--owner=0', '--group=0', '--numeric-owner'];
  execFileSync('tar', ['--format=ustar', ...owners, '-czf', tmp, '--', ...files], { env });
  const list = execFileSync('tar', ['-tzf', tmp], { env, encoding: 'utf8' });
  if (list !== files.join('\n') + '\n') throw new Error('压缩包与清单不一致');
  const hash = createHash('sha256').update(readFileSync(tmp)).digest('hex');
  const name = 'proof-' + hash.slice(0, 16) + '.tgz';
  const dest = '.proof/releases/' + name;
  renameSync(tmp, dest);
  writeFileSync(dest + '.sha256', hash + '  ' + name + '\n', { mode: 0o600 });
  console.log(files.length, '个已核对的文件', dest, hash);
} finally {
  rmSync(tmp, { force: true });
}
