import { constants } from 'node:fs';
import { access, lstat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { channel, privateDirectory, socketPath } from './transport.js';

const production = () => process.env.NODE_ENV === 'production' || process.env.PROOF_MODE === 'public';

export function useRunner() {
  return production() || process.env.PROOF_RUNNER_SOCKET !== undefined;
}

async function denyDocker(path: string) {
  try {
    await access(path, constants.W_OK);
  } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
  throw new Error('生产工作台不应拥有 Docker 权限。');
}

async function checkSocket(optional: boolean) {
  const path = socketPath();
  try {
    const parent = await privateDirectory(path);
    if (production()) {
      if (!parent.uid || parent.uid === process.getuid?.())
        throw new Error('工作台和执行服务必须使用独立账户。');
      await denyDocker(`/run/user/${parent.uid}/docker.sock`);
    }
    const stat = await lstat(path);
    if (
      !stat.isSocket() ||
      stat.uid !== parent.uid ||
      stat.gid !== parent.gid ||
      (production() ? (stat.mode & 0o777) !== 0o660 : ![0o600, 0o660].includes(stat.mode & 0o777))
    )
      throw new Error('执行服务套接字权限无效。');
  } catch (error) {
    if (!optional || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return path;
}

// A stopped runner must not prevent access to previously saved work.
export async function assertWebIsolation() {
  if (!production()) return;
  const uid = process.getuid?.();
  if (!uid || Object.keys(process.env).some((key) => key.startsWith('DOCKER_') && process.env[key]))
    throw new Error('生产工作台不能以 root 运行或配置 Docker。');
  for (const path of ['/var/run/docker.sock', '/run/docker.sock', `/run/user/${uid}/docker.sock`])
    await denyDocker(path);
  await checkSocket(true);
}

export async function connectRunner(signal?: AbortSignal) {
  const path = await checkSocket(false);
  signal?.throwIfAborted();
  return channel(createConnection(path), signal);
}

export async function runnerReady(target: 'builder' | 'verifier') {
  try {
    const link = await connectRunner();
    try {
      const response = await link.request({ op: 'ready', target }, 128, 5000);
      return (response as { ready?: boolean })?.ready === true;
    } finally {
      link.close();
    }
  } catch {
    return false;
  }
}
