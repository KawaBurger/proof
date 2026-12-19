import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { containsProviderKey } from './credentials.js';

const maxSource = 1024 * 1024;
const sourcePath = /^src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:ts|tsx|css)$/;
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function isSourcePath(path: string): boolean {
  return (
    typeof path === 'string' &&
    path.length <= 160 &&
    sourcePath.test(path) &&
    !path.split('/').includes('node_modules')
  );
}

// File names are keys in a bounded JSON document and never host paths.
// Sorting makes identical workspaces converge even if files were edited in a different order.
export function encodeSources(files: Record<string, string>, options?: { partial?: boolean }): string {
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('项目文件格式无效。');
  const names = Object.keys(files);
  if ((!options?.partial && !names.includes('src/App.tsx')) || names.length > 64) {
    throw new Error('项目需包含 src/App.tsx，最多支持 64 个源文件。');
  }
  const sorted: Record<string, string> = Object.create(null);
  let bytes = 0;
  for (const name of names.sort()) {
    const value = files[name];
    if (!isSourcePath(name) || typeof value !== 'string' || value.includes('\0')) {
      throw new Error('仅允许 src 下的 TS、TSX 与 CSS 源文件。');
    }
    bytes += Buffer.byteLength(value);
    if (bytes > maxSource) throw new Error('源码超过 1 MiB。');
    if (containsProviderKey(name) || containsProviderKey(value)) throw new Error('源码中不能包含密钥。');
    sorted[name] = value;
  }
  const payload = JSON.stringify(sorted);
  if (Buffer.byteLength(payload) > maxSource) throw new Error('源码请求超过 1 MiB。');
  return payload;
}

export function snapshots(root: string) {
  const location = (digest: string) => {
    if (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) throw new Error('源码摘要无效。');
    return join(root, digest + '.json');
  };

  async function checkRoot() {
    if (!(await lstat(root)).isDirectory()) throw new Error('源码存储目录无效。');
  }

  async function read(digest: string): Promise<Record<string, string>> {
    const path = location(digest);
    await checkRoot();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > maxSource || (info.mode & 0o222) !== 0) {
        throw new Error('源码快照文件无效。');
      }
      const bytes = await file.readFile();
      if (sha256(bytes) !== digest) throw new Error('源码快照校验失败。');
      const files = JSON.parse(bytes.toString('utf8'));
      if (!Buffer.from(encodeSources(files)).equals(bytes)) throw new Error('源码快照格式无效。');
      return files;
    } finally {
      await file.close();
    }
  }

  async function save(files: Record<string, string>): Promise<string> {
    const payload = encodeSources(files);
    const digest = sha256(payload);
    const dest = location(digest);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await checkRoot();
    const temp = join(root, '.' + randomUUID());
    const file = await open(temp, 'wx', 0o400);
    try {
      try {
        await file.writeFile(payload);
        await file.sync();
      } finally {
        await file.close();
      }
      // Link only a complete file. Another writer may have published it already.
      await link(temp, dest).catch(async (error) => {
        if (error.code !== 'EEXIST') throw error;
        await read(digest);
      });
      return digest;
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  return { save, read };
}
