import { constants } from 'node:fs';
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const cap = 16 * 1024 * 1024;
export function mediaType(bytes: Buffer) {
  if (bytes.length <= 4 * 1024 * 1024 && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a')
    return 'image/png';
  if (bytes.length <= cap && bytes.subarray(0, 4).toString('hex') === '1a45dfa3') return 'video/webm';
  throw new Error('Invalid evidence');
}
export function evidenceStore(root: string) {
  async function read(digest: string) {
    if (!/^[a-f0-9]{64}$/.test(digest) || !(await lstat(root)).isDirectory())
      throw new Error('Invalid evidence');
    const file = await open(
      join(root, digest),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > cap || info.mode & 0o222) throw new Error('Invalid evidence');
      const bytes = await file.readFile();
      if (sha(bytes) !== digest) throw new Error('Invalid evidence');
      return { bytes, type: mediaType(bytes) };
    } finally {
      await file.close();
    }
  }
  async function save(bytes: Buffer, type: 'video/webm' | 'image/png') {
    if (mediaType(bytes) !== type) throw new Error('Invalid media type');
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await lstat(root)).isDirectory()) throw new Error('Invalid storage root');
    const digest = sha(bytes),
      temp = join(root, '.' + randomUUID());
    const file = await open(temp, 'wx', 0o400);
    try {
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
      await link(temp, join(root, digest)).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
      await read(digest);
      return digest;
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  return { save, read };
}
export type EvidenceStore = ReturnType<typeof evidenceStore>;
