import type { Socket } from 'node:net';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, normalize } from 'node:path';

export function socketPath(path = process.env.PROOF_RUNNER_SOCKET) {
  if (
    !path ||
    !isAbsolute(path) ||
    normalize(path) !== path ||
    path.endsWith('/') ||
    path.includes('\0') ||
    Buffer.byteLength(path) > 100 ||
    path.endsWith('/docker.sock')
  )
    throw new Error('执行服务套接字路径无效。');
  return path;
}

export async function privateDirectory(path: string) {
  const dir = dirname(socketPath(path));
  const stat = await lstat(dir);
  if (!stat.isDirectory() || (stat.mode & 0o027) !== 0 || (await realpath(dir)) !== dir)
    throw new Error('执行服务目录权限无效。');
  return stat;
}

// A socket belongs to one job. Never buffer a second request while Docker is
// busy. Bound bytes before parsing, including a peer that never sends LF.
export function channel(socket: Socket, signal?: AbortSignal) {
  let reader: { resolve(value: unknown): void; reject(): void; limit: number } | undefined;
  let chunks: Buffer[] = [],
    bytes = 0;
  const close = () => socket.destroy();
  socket.on('error', close);
  socket.on('close', () => {
    signal?.removeEventListener('abort', close);
    reader?.reject();
  });
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();
  socket.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    const end = chunk.indexOf(10);
    if (!reader || socket.writableLength || bytes > reader.limit || (end !== -1 && end !== chunk.length - 1))
      return close();
    chunks.push(chunk);
    if (end === -1) return;
    try {
      reader.resolve(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')));
      reader = undefined;
      chunks = [];
      bytes = 0;
    } catch {
      close();
    }
  });

  function read(limit: number, timeout: number) {
    if (reader || socket.destroyed) throw new Error('执行服务通道不可用。');
    const timer = setTimeout(close, timeout);
    return new Promise<unknown>((resolve, reject) => {
      reader = { resolve, reject: () => reject(new Error('执行服务连接已中断。')), limit };
    }).finally(() => clearTimeout(timer));
  }
  function write(message: object) {
    if (socket.destroyed) return;
    socket.write(JSON.stringify(message) + '\n');
  }
  return {
    close,
    read,
    write,
    async request(message: object, limit: number, timeout: number) {
      const reply = read(limit, timeout);
      write(message);
      return reply;
    },
  };
}
