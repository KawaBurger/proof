import pg from 'pg';
import { resolve } from 'node:path';
import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65535);

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const apiPort = port.parse(env.PROOF_PORT ?? 4617);
  const previewPort = port.parse(env.PROOF_PREVIEW_PORT ?? 4618);
  if (apiPort === previewPort) throw new Error('需要两个独立端口');
  const mode = z.enum(['local', 'invite', 'public']).parse(env.PROOF_MODE ?? 'local');
  const qwenRegion = z.enum(['beijing', 'singapore']).default('beijing').parse(env.PROOF_QWEN_REGION);
  const domains = [env.PROOF_STUDIO_HOST, env.PROOF_PREVIEW_HOST, env.PROOF_APPS_HOST];
  if (mode !== 'public' && (env.NODE_ENV === 'production' || domains.some(Boolean)))
    throw new Error('生产环境必须启用公开部署配置。');
  if (
    mode === 'public' &&
    (!env.PROOF_RUNNER_SOCKET?.startsWith('/') ||
      new Set(domains).size !== 3 ||
      domains.some(
        (h) => !h || h.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h),
      ))
  )
    throw new Error('生产环境需要三个独立主机名和执行器。');
  const origins =
    mode === 'public'
      ? { studio: 'https://' + domains[0], preview: 'https://' + domains[1], apps: 'https://' + domains[2] }
      : undefined;
  return {
    mode,
    qwenRegion,
    origins,
    apiPort,
    previewPort,
    webRoot: resolve('dist/web'),
    storeRoot: resolve(env.PROOF_STORE_ROOT || '.proof/builds'),
    modelConfigured: Boolean(env.DEEPSEEK_API_KEY?.trim()),
  };
}
export type Config = ReturnType<typeof loadConfig>;
export type QwenRegion = Config['qwenRegion'];

export function openDatabase() {
  if (!process.env.DATABASE_URL) throw new Error('数据库未配置，请先运行 npm run setup');
  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 8,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 15000,
    statement_timeout: 15000,
  });
  pool.on('error', () => console.error('数据库连接已断开，将在下一次请求时重连。'));
  return pool;
}
