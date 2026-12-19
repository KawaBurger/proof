import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, link, unlink, lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { authorize, DbError, record, transaction } from '../db/index.js';
import type { Check } from '../acceptance/types.js';
import { BuildError } from '../executor/index.js';
import { containsProviderKey } from '../credentials.js';
import type { QwenRegion } from '../config.js';

export const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
export type Picture = {
  digest: string;
  title: string;
  source: 'qwen' | 'pixabay';
  author?: string;
  url?: string;
  license?: string;
  licenseUrl?: string;
};
export type Direction = {
  id: string;
  title: string;
  description: string;
  status: 'queued' | 'drawing' | 'ready' | 'failed';
  digest?: string;
  error?: string;
  retryable?: boolean;
};
export type Design = {
  batch: string;
  round: number;
  status: 'drawing' | 'waiting' | 'selected' | 'skipped';
  options: Direction[];
  chosen?: string;
  feedback?: string;
};
export type Pick = { label: string; scope: 'one' | 'all'; replaceImage?: boolean };
export type LocationHint = {
  file: string;
  line: number;
  instance?: string;
  asset?: string;
  component?: string;
};
export type JobMedia = {
  purpose: 'design' | 'asset';
  state: 'pending' | 'completed' | 'unknown' | 'rejected';
  id: string;
  digest?: string;
  requestId?: string;
  // Older requests only recorded fen. New charges use integer millionths of a yuan.
  fen: number;
  micro?: number;
  region?: QwenRegion;
  model: string;
  tries: number;
};
export type Meta = {
  action?: 'recheck' | 'repair';
  reviewDigest?: string;
  reviewPrompt?: string;
  reviewDesign?: string;
  wantDesign?: boolean;
  assets?: boolean;
  search?: boolean;
  selection?: Pick;
  location?: LocationHint;
  design?: Design;
  previous?: Design[];
  checks?: Check[];
  feedback?: string;
  images?: Picture[];
  requests?: Record<string, JobMedia>;
};
export const stale = () => new DbError(409, '当前选项已失效，请刷新后使用最新一组。');
export const validDigest = /^[a-f0-9]{64}$/;

export function imageStore(root: string) {
  const location = (digest: string) => {
    if (!validDigest.test(digest)) throw new Error('Invalid image');
    return join(root, digest + '.webp');
  };
  async function read(digest: string) {
    if (!(await lstat(root)).isDirectory()) throw new Error('Invalid image root');
    const file = await open(
      location(digest),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 307200 || stat.mode & 0o222) throw new Error('Invalid image file');
      const data = await file.readFile();
      if (
        hash(data) !== digest ||
        data.toString('ascii', 0, 4) !== 'RIFF' ||
        data.toString('ascii', 8, 12) !== 'WEBP'
      )
        throw new Error('Image integrity');
      return data;
    } finally {
      await file.close();
    }
  }
  async function save(data: Buffer) {
    if (
      data.length > 307200 ||
      data.toString('ascii', 0, 4) !== 'RIFF' ||
      data.toString('ascii', 8, 12) !== 'WEBP'
    )
      throw new Error('Invalid image');
    const digest = hash(data);
    await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await lstat(root)).isDirectory()) throw new Error('Invalid image root');
    const tmp = join(root, '.' + randomUUID());
    await writeFile(tmp, data, { flag: 'wx', mode: 0o400 });
    try {
      await link(tmp, location(digest)).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
      await read(digest);
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return digest;
  }
  return { save, read };
}
export type ImageStore = ReturnType<typeof imageStore>;

// All writes to a run (including cost reservations) serialize on the same row
// as cancellation. An external response has no authority to revive a run.
export async function editMeta<T>(
  pool: Pool,
  id: string,
  fn: (meta: Meta, client: PoolClient, run: { id: string; projectId: string }) => Promise<T>,
  waiting = false,
) {
  return transaction(pool, async (client) => {
    const { rows } = await client.query<{ status: string; metadata: Meta; id: string; projectId: string }>(
      'SELECT id,project_id AS "projectId",metadata,status FROM runs WHERE id=$1 FOR UPDATE',
      [id],
    );
    const run = rows[0];
    if (!run || run.status !== (waiting ? 'waiting' : 'running')) throw stale();
    const out = await fn(run.metadata, client, run);
    if (containsProviderKey(JSON.stringify(run.metadata))) throw new DbError(400, '请移除密钥后重试。');
    await client.query('UPDATE runs SET metadata=$2::jsonb,heartbeat_at=clock_timestamp() WHERE id=$1', [
      id,
      run.metadata,
    ]);
    return out;
  });
}

export async function owns(pool: Pool, projectId: string, digest: string, assetOnly = false) {
  if (!validDigest.test(digest)) return false;
  // Both current and archived proofs are viewable, but only attached assets
  // may be embedded in a build or used as the source of a redraw.
  const design = { options: [{ digest, status: 'ready' }] };
  const { rows } = await pool.query(
    `SELECT 1 FROM runs WHERE project_id=$1 AND
     (metadata->'images' @> $2::jsonb OR (NOT $3::boolean AND (
       metadata->'design' @> $4::jsonb OR metadata->'previous' @> jsonb_build_array($4::jsonb)
     ))) LIMIT 1`,
    [projectId, JSON.stringify([{ digest }]), assetOnly, design],
  );
  return !!rows.length;
}

// References stay small inside snapshots. Materialize only explicitly attached
// assets after compilation, so the editor and builder never receive private files.
export async function materialize(
  output: { html: string; digest: string },
  pool: Pool,
  projectId: string,
  store: ImageStore,
) {
  if (!output.html.includes('proof-image:')) return output;
  const ids = new Set(Array.from(output.html.matchAll(/proof-image:([0-9a-f]{64})/g), (m) => m[1]));
  let html = output.html;
  for (const digest of ids) {
    if (!(await owns(pool, projectId, digest, true)))
      throw new BuildError('invalid_source', '该素材未获本项目授权，请使用本任务提供的原始素材编号。');
    const data = await store.read(digest);
    const key = 'proof-image:' + digest;
    const copies = html.split(key).length - 1;
    if ((copies * data.length * 4) / 3 + Buffer.byteLength(html) > 2097152)
      throw new BuildError('compile_failed', '图片总大小超出上限，请复用同一个图片常量，减少重复引用。');
    html = html.replaceAll(key, 'data:image/webp;base64,' + data.toString('base64'));
  }
  if (html.includes('proof-image:'))
    throw new BuildError('invalid_source', '素材编号不完整，请使用工具返回的完整地址。');
  return { html, digest: hash(html) };
}

export type Choice = {
  batch: string;
  action: 'skip' | 'select' | 'auto' | 'regenerate' | 'retry';
  optionId?: string;
  feedback?: string;
};
export async function resumeDesign(pool: Pool, projectId: string, token: string, id: string, choice: Choice) {
  return editMeta(
    pool,
    id,
    async (meta, client, run) => {
      await authorize(client, projectId, token);
      const d = meta.design;
      if (run.projectId !== projectId || !d || d.batch !== choice.batch || d.status !== 'waiting')
        throw stale();
      const feedback = choice.feedback?.trim();
      if (feedback) meta.feedback = [meta.feedback, feedback].filter(Boolean).join('。').slice(-1200);
      let summary: string;
      if (choice.action === 'regenerate') {
        if (d.round >= 2) throw new DbError(409, '本次已到两组选稿上限，请选一张或跳过。');
        (meta.previous ??= []).push(d);
        delete meta.design;
        summary = '再看一组不同的设计稿';
      } else if (choice.action === 'retry') {
        const failed = d.options.filter((o) => o.status === 'failed' && o.retryable);
        if (!failed.length) throw stale();
        for (const o of failed) {
          o.status = 'queued';
          delete o.error;
          delete o.retryable;
        }
        d.status = 'drawing';
        d.batch = randomUUID();
        summary = '只重试已确认失败的设计图';
      } else if (choice.action === 'skip') {
        d.status = 'skipped';
        summary = '跳过设计稿，直接制作';
      } else {
        const pick = d.options.find(
          (o) => o.status === 'ready' && o.digest && (choice.action === 'auto' || o.id === choice.optionId),
        );
        if (!pick) throw stale();
        d.chosen = pick.id;
        d.status = 'selected';
        summary = '选用「' + pick.title + '」';
      }
      if (feedback) d.feedback = feedback;
      if (feedback && /价格|金额|满减|[0-9]|增加|添加|移除|删掉|新增|去掉|功能|规则|改成|改为/.test(feedback))
        delete meta.checks;
      await client.query(
        "UPDATE runs SET status='running',heartbeat_at=clock_timestamp(),question=NULL WHERE id=$1",
        [id],
      );
      await record(client, run, 'run.answered', summary + (feedback ? '。' + feedback : ''));
      return { id, status: 'running' as const };
    },
    true,
  );
}
