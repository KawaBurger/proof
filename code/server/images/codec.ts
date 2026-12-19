import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const worker = fileURLToPath(new URL('./codec-worker.ts', import.meta.url));
const dependencies = fileURLToPath(new URL('../../node_modules/', import.meta.url));
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_WEBP_BYTES = 300 * 1024;

export type ProcessedImage = {
  bytes: Buffer;
  mime: 'image/webp';
  width: number;
  height: number;
};

export function imageMime(bytes: Buffer) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
}

// Keep libvips outside the server. The process receives only image bytes, never
// the provider's credentials, its response, a user-selected path or a URL.
export async function processImage(bytes: Buffer, signal?: AbortSignal): Promise<ProcessedImage> {
  if (!Buffer.isBuffer(bytes) || bytes.length > MAX_IMAGE_BYTES || !imageMime(bytes)) {
    throw new Error('图片格式无效或超过 8 MiB。');
  }
  try {
    signal?.throwIfAborted();
    const decoding = exec(process.execPath, [
      '--permission', '--allow-addons', '--allow-fs-read=' + dependencies, '--allow-fs-read=' + worker,
      '--max-old-space-size=64', '--disallow-code-generation-from-strings',
      worker, String(MAX_WEBP_BYTES),
    ], {
      env: { UV_THREADPOOL_SIZE: '1', VIPS_CONCURRENCY: '1' },
      signal, timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: MAX_WEBP_BYTES + 4, encoding: 'buffer',
    });
    decoding.child.stdin?.on('error', () => {}).end(bytes);
    const { stdout } = await decoding;
    const width = stdout.readUInt16BE(0);
    const height = stdout.readUInt16BE(2);
    const data = stdout.subarray(4);
    if (!width || !height || Math.max(width, height) > 1600 || imageMime(data) !== 'image/webp') {
      throw new Error();
    }
    return { bytes: data, mime: 'image/webp', width, height };
  } catch {
    if (signal?.aborted) throw new DOMException('图片处理已取消。', 'AbortError');
    throw new Error('图片损坏、格式不受支持或超过处理限制。');
  }
}
