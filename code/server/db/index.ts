import { claim, type Guest } from '../access.js';
import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { stepIssues, type Attempt, type Check } from '../acceptance/types.js';
import { validVisual } from '../acceptance/visual.js';
import type { Design, Meta, Pick as Selection, Picture } from '../images/store.js';
import { migrations } from './schema.js';
import { containsProviderKey, redactProviderKeys } from '../credentials.js';

export class DbError extends Error {
  readonly statusCode: 400 | 403 | 404 | 409 | 429 | 503;
  constructor(statusCode: 400 | 403 | 404 | 409 | 429 | 503, message: string) {
    super(message);
    this.name = 'DbError';
    this.statusCode = statusCode;
  }
}

type Status = 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
type Clarification = { text: string; choices: string[] };
export interface ModelUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}
export interface RunRow {
  action?: Meta['action'] | null;
  id: string;
  projectId: string;
  status: Status;
  error: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  baseBuildId: string | null;
  baseVersionId?: string | null;
  design?: Design | null;
  previousDesigns?: Design[];
  selection?: Selection | null;
  images?: Picture[];
  usage: ModelUsage & { calls: number };
  question: Clarification | null;
  checks: Check[];
  attempts: Attempt[];
}
interface BuildRow {
  id: string;
  runId: string;
  digest: string;
  snapshotId: string | null;
  version: number | null;
  createdAt: Date;
}
export interface VersionRow {
  id: string;
  number: number;
  sourceVersionId: string | null;
  buildId: string;
  restored: boolean;
  createdAt: Date;
}
interface MessageRow {
  id: string;
  runId: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: Date;
}
interface EventRow {
  seq: number;
  runId: string;
  type: string;
  data: Record<string, unknown>;
  createdAt: Date;
}

export const runFields = `id, project_id AS "projectId", status, error, created_at AS "createdAt",
  finished_at AS "finishedAt", base_build_id AS "baseBuildId",
  base_version_id AS "baseVersionId", metadata->>'action' AS action, metadata->'design' AS design, metadata->'selection' AS selection,
  COALESCE(metadata->'previous', '[]'::jsonb) AS "previousDesigns",
  COALESCE(metadata->'images', '[]'::jsonb) AS images,
  question, COALESCE(frozen_checks,'[]'::jsonb) AS checks,
  COALESCE((SELECT jsonb_agg(a.report ORDER BY a.sequence)
    FROM review_attempts a WHERE a.run_id = runs.id), '[]'::jsonb) AS attempts,
  json_build_object('calls', model_calls, 'input', input_tokens, 'output', output_tokens,
    'cacheRead', cache_read_tokens, 'cacheWrite', cache_write_tokens, 'costUsd', cost_usd) AS usage`;
const buildFields = `id, run_id AS "runId", digest, snapshot_id AS "snapshotId", created_at AS "createdAt",
  (SELECT v.number FROM versions v WHERE v.acceptance_run_id=builds.run_id AND v.build_id=builds.id) AS version`;
export const versionFields = `id, number, source_version_id AS "sourceVersionId", build_id AS "buildId",
  restored, created_at AS "createdAt"`;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const missing = () => new DbError(404, '找不到该项目或任务。');
const hash = (token: string) => createHash('sha256').update(token).digest();

function text(value: string, max: number, credentials: 'reject' | 'redact' = 'reject'): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
    throw new DbError(400, '内容为空、过长或包含无效字符。');
  }
  if (credentials === 'redact') return redactProviderKeys(value.trim());
  if (containsProviderKey(value)) throw new DbError(400, '请移除密钥后重试。');
  return value.trim();
}

export function withDate<T extends { createdAt: Date }>(row: T) {
  const { createdAt, ...rest } = row;
  return { ...rest, createdAt: createdAt.toISOString() };
}

export function asRun({ finishedAt, action, ...rest }: RunRow) {
  return { ...withDate(rest), ...(action && { action }), finishedAt: finishedAt?.toISOString() ?? null };
}

export type Run = ReturnType<typeof asRun>;
export type Build = ReturnType<typeof withDate<BuildRow>>;
export type Version = ReturnType<typeof withDate<VersionRow>>;
export type Message = ReturnType<typeof withDate<MessageRow>> & { question?: Clarification };
export type RunEvent = ReturnType<typeof withDate<EventRow>>;

export async function transaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
  readOnly = false,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function migrate(pool: Pool) {
  await transaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext(current_schema || '.proof_migrations'))");
    await client.query(`CREATE TABLE IF NOT EXISTS proof_migrations (
      version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`);
    for (const { version, sql } of migrations) {
      const applied = await client.query('SELECT 1 FROM proof_migrations WHERE version = $1', [version]);
      if (applied.rowCount) continue;
      await client.query(sql);
      await client.query('INSERT INTO proof_migrations(version) VALUES ($1)', [version]);
    }
  });
}

export async function createProject(pool: Pool, name: string, guest?: Guest) {
  const token = randomBytes(32).toString('base64url');
  if (!guest) {
    const result = await pool.query<{ id: string }>(
      'INSERT INTO projects(name,token_hash) VALUES ($1,$2) RETURNING id',
      [text(name, 100), hash(token)],
    );
    return { projectId: result.rows[0]!.id, token };
  }
  return transaction(pool, async (client) => {
    await claim(client, guest);
    const result = await client.query<{ id: string }>(
      'INSERT INTO projects(name, token_hash,invite_id) VALUES ($1,$2,$3) RETURNING id',
      [text(name, 100), hash(token), guest.inviteId],
    );
    return { projectId: result.rows[0]!.id, token };
  });
}

export async function authorize(
  client: PoolClient,
  projectId: string,
  token: string,
  lock?: 'edit' | 'publish',
) {
  if (
    typeof projectId !== 'string' ||
    !uuid.test(projectId) ||
    typeof token !== 'string' ||
    !/^[a-zA-Z0-9_-]{43}$/.test(token)
  )
    throw missing();
  // Publication changes a unique key. Take its full lock up front to avoid
  // upgrading past a concurrent new run's foreign-key lock on this project.
  const clause = lock === 'publish' ? 'FOR UPDATE' : lock === 'edit' ? 'FOR NO KEY UPDATE' : '';
  const { rows } = await client.query<{
    id: string;
    name: string;
    createdAt: Date;
    lastSeq: number;
    currentVersionId: string | null;
    publishedVersionId: string | null;
    publicationKey: string | null;
    workingBuildId: string | null;
  }>(
    `SELECT id, name, created_at AS "createdAt", last_seq AS "lastSeq",
      current_version_id AS "currentVersionId", published_version_id AS "publishedVersionId",
      publication_key AS "publicationKey", working_build_id AS "workingBuildId"
     FROM projects WHERE id = $1 AND token_hash = $2 ${clause}`,
    [projectId, hash(token)],
  );
  if (!rows[0]) throw missing();
  return rows[0];
}

// A consistent snapshot prevents an event written during a reload from being
// skipped between the snapshot and the first request for events after lastSeq.
export async function readProject(pool: Pool, projectId: string, token: string) {
  return transaction(
    pool,
    async (client) => {
      const { id, name, createdAt, ...pointers } = await authorize(client, projectId, token);
      const runs = await client.query<RunRow>(
        `SELECT ${runFields} FROM runs
      WHERE project_id = $1 ORDER BY created_at, id`,
        [projectId],
      );
      const messages = await client.query<MessageRow & { question: Clarification | null }>(
        `
      SELECT m.id, e.run_id AS "runId", m.role, m.content, e.created_at AS "createdAt",
             e.data->'question' AS question
      FROM messages m JOIN events e USING (project_id, seq)
      WHERE project_id = $1 ORDER BY seq`,
        [projectId],
      );
      const builds = await client.query<BuildRow>(
        `SELECT * FROM (
          SELECT DISTINCT ON (run_id) ${buildFields} FROM builds
            WHERE project_id=$1 AND EXISTS (
              SELECT 1 FROM runs r WHERE r.id=builds.run_id AND r.status IN ('running','succeeded')
            )
          ORDER BY run_id, created_at DESC, id DESC
        ) visible ORDER BY "createdAt", id`,
        [projectId],
      );
      const versions = await client.query<VersionRow>(
        `SELECT ${versionFields} FROM accepted_versions WHERE project_id=$1 ORDER BY number`,
        [projectId],
      );
      return {
        project: withDate({ id, name, createdAt }),
        ...pointers,
        versions: versions.rows.map(withDate),
        runs: runs.rows.map(asRun),
        messages: messages.rows.map(
          ({ question, ...row }): Message => ({
            ...withDate(row),
            ...(question && { question }),
          }),
        ),
        builds: builds.rows.map(withDate),
      };
    },
    true,
  );
}

export async function listEvents(
  pool: Pool,
  projectId: string,
  token: string,
  afterSeq = 0,
): Promise<RunEvent[]> {
  if (!Number.isInteger(afterSeq) || afterSeq < 0 || afterSeq > 2147483647) {
    throw new DbError(400, '事件序号无效。');
  }
  return transaction(
    pool,
    async (client) => {
      await authorize(client, projectId, token);
      const { rows } = await client.query<EventRow>(
        `
      SELECT seq, run_id AS "runId", type, data, created_at AS "createdAt"
      FROM events WHERE project_id = $1 AND seq > $2 ORDER BY seq LIMIT 200`,
        [projectId, afterSeq],
      );
      return rows.map(withDate);
    },
    true,
  );
}

// The run row is already locked by the caller. Allocate a per-project cursor
// under a row lock so concurrent transactions cannot commit out of order.
export async function record(
  client: PoolClient,
  run: Pick<RunRow, 'id' | 'projectId'>,
  type: string,
  content: string,
  extra: { buildId?: string; digest?: string; question?: Clarification } = {},
) {
  const user = type === 'run.started' || type === 'run.answered';
  const data = user ? { prompt: content } : { summary: content, ...extra };
  await client.query(
    `
    WITH cursor AS (
      UPDATE projects SET last_seq = last_seq + 1 WHERE id = $1 RETURNING id, last_seq
    ), added AS (
      INSERT INTO events(project_id, seq, run_id, type, data)
      SELECT id, last_seq, $2, $3, $4 FROM cursor RETURNING project_id, seq
    )
    INSERT INTO messages(project_id, seq, role, content)
    SELECT project_id, seq, $5, $6 FROM added`,
    [run.projectId, run.id, type, data, user ? 'user' : 'assistant', content],
  );
}

// Both actions reuse a server-owned contract. Never copy media permissions,
// usage counters, selection tickets or pending image requests from a prior run.
async function reviewSource(client: PoolClient, run: RunRow): Promise<Meta> {
  const { rows } = await client.query<{
    digest: string;
    checks: Check[];
    metadata: Meta;
    prompt: string;
  }>(
    `SELECT b.digest, r.frozen_checks AS checks, r.metadata,
        concat_ws(E'\\n', e.data->>'prompt', r.clarification, r.metadata->>'feedback') AS prompt
       FROM builds b JOIN runs r ON r.project_id=b.project_id AND r.id=b.run_id
       JOIN events e ON e.project_id=r.project_id AND e.run_id=r.id AND e.type='run.started'
       JOIN review_attempts a ON a.project_id=b.project_id AND a.build_id=b.id AND a.run_id=r.id
       WHERE b.project_id=$1 AND b.id=$2 AND b.snapshot_id IS NOT NULL AND r.status='succeeded'`,
    [run.projectId, run.baseBuildId],
  );
  const source = rows[0];
  if (!source?.checks?.length) throw new DbError(409, '当前稿没有可复用的验收条件。');
  const { design, reviewDesign, reviewPrompt } = source.metadata;
  return {
    checks: source.checks,
    reviewDigest: source.digest,
    reviewPrompt: reviewPrompt ?? source.prompt,
    reviewDesign: reviewDesign ?? design?.options.find((o) => o.id === design.chosen)?.digest,
  };
}

export async function startRun(
  pool: Pool,
  input: {
    projectId: string;
    token: string;
    prompt: string;
    baseBuildId?: string | null;
    fromVersionId?: string;
    metadata?: Record<string, unknown>;
    guest?: Guest;
  },
): Promise<Run> {
  const prompt = text(input.prompt, 8000);
  if (input.metadata && containsProviderKey(JSON.stringify(input.metadata)))
    throw new DbError(400, '请移除密钥后重试。');
  return transaction(pool, async (client) => {
    await authorize(client, input.projectId, input.token);
    if (input.guest) await claim(client, input.guest, input.projectId);
    const { rows } = await client.query<RunRow>(
      `
      INSERT INTO runs(project_id, status, metadata, invite_id) VALUES ($1, 'running', $2,$3)
      ON CONFLICT DO NOTHING
      RETURNING ${runFields}`,
      [input.projectId, input.metadata ?? {}, input.guest?.inviteId ?? null],
    );
    const run = rows[0];
    if (!run) throw new DbError(409, '已有任务在执行，请稍后再试。');

    // Acquire the active-run slot before reading the base. An earlier completion
    // may commit while INSERT waits on the partial unique index. Under READ
    // COMMITTED the next statement sees its new head. Serialize with restores
    // as well, since they can change the editable draft without a new build.
    const project = await authorize(client, input.projectId, input.token, 'edit');
    run.baseBuildId = project.workingBuildId;
    run.baseVersionId = project.currentVersionId;
    if (input.fromVersionId !== undefined) {
      if (!uuid.test(input.fromVersionId)) throw missing();
      const source = await client.query<{ id: string; build_id: string }>(
        'SELECT id, build_id FROM accepted_versions WHERE project_id=$1 AND id=$2',
        [input.projectId, input.fromVersionId],
      );
      if (!source.rows[0]) throw missing();
      run.baseVersionId = source.rows[0].id;
      run.baseBuildId = source.rows[0].build_id;
      if (input.baseBuildId !== run.baseBuildId) throw new DbError(409, '所选版本与试用稿不一致。');
    } else if (input.baseBuildId !== undefined && input.baseBuildId !== run.baseBuildId) {
      throw new DbError(409, '试用稿已更新，请刷新后在最新试用稿上继续修改。');
    }
    if (
      run.action &&
      (!input.baseBuildId || input.fromVersionId || input.baseBuildId !== project.workingBuildId)
    )
      throw new DbError(409, '只能验收当前试用稿。');
    const source = run.action ? await reviewSource(client, run) : {};
    await client.query(
      'UPDATE runs SET base_build_id=$2, base_version_id=$3, expected_head_id=$4, metadata=metadata || $5::jsonb WHERE id=$1',
      [run.id, run.baseBuildId, run.baseVersionId, project.currentVersionId, source],
    );
    await record(client, run, 'run.started', prompt);
    return asRun(run);
  });
}

export async function cancelRun(pool: Pool, projectId: string, token: string, runId: string): Promise<Run> {
  if (typeof runId !== 'string' || !uuid.test(runId)) throw missing();
  return transaction(pool, async (client) => {
    await authorize(client, projectId, token);
    const { rows } = await client.query<RunRow>(
      `
      UPDATE runs SET status = 'cancelled', question = NULL, finished_at = clock_timestamp()
      WHERE project_id = $1 AND id = $2 AND status IN ('running','waiting')
      RETURNING ${runFields}`,
      [projectId, runId],
    );
    if (rows[0]) {
      await record(client, rows[0], 'run.cancelled', '已停止任务。');
      return asRun(rows[0]);
    }
    const existing = await client.query<RunRow>(
      `SELECT ${runFields} FROM runs
      WHERE project_id = $1 AND id = $2`,
      [projectId, runId],
    );
    const run = existing.rows[0];
    if (!run) throw missing();
    if (run.status !== 'cancelled') throw new DbError(409, '任务已经结束。');
    return asRun(run);
  });
}

// The functions below are for the trusted worker only. A stale run identifier
// can never acquire the lease of a later run, even within the same project.
export async function readRunContext(pool: Pool, runId: string) {
  const { rows } = await pool.query<{
    prompt: string;
    projectId: string;
    metadata: Meta;
    checks: Check[];
    baseVersionId: string | null;
    base: { id: string; snapshotDigest: string | null } | null;
    history: string[];
    answer: string | null;
  }>(
    `SELECT COALESCE(r.metadata->>'reviewPrompt', current_event.data->>'prompt') AS prompt, r.clarification AS answer,
        r.project_id AS "projectId", r.metadata, COALESCE(r.frozen_checks,'[]'::jsonb) AS checks,
        r.base_version_id AS "baseVersionId",
        CASE WHEN b.id IS NOT NULL THEN
          json_build_object('id', b.id, 'snapshotDigest', s.digest) END AS base,
        ARRAY(
          -- Walk only the source lineage. A later sibling's requests must
          -- never leak into an edit based on an earlier version.
          WITH RECURSIVE lineage(build_id, depth) AS (
            SELECT r.base_build_id, 1
            UNION ALL
            SELECT parent.base_build_id, l.depth+1 FROM lineage l
            JOIN builds ancestor ON ancestor.project_id=r.project_id AND ancestor.id=l.build_id
            JOIN runs parent ON parent.id=ancestor.run_id
            WHERE l.depth<4 AND parent.base_build_id IS NOT NULL
          )
          SELECT COALESCE(earlier.metadata->>'reviewPrompt', concat_ws(E'\\n', prev.data->>'prompt', earlier.clarification))
          FROM lineage l JOIN builds completed ON completed.project_id=r.project_id AND completed.id=l.build_id
          JOIN runs earlier ON earlier.id=completed.run_id AND earlier.status='succeeded'
          JOIN events prev ON prev.project_id=r.project_id AND prev.run_id=earlier.id AND prev.type='run.started'
          ORDER BY l.depth DESC
        ) AS history
      FROM runs r
      JOIN events current_event ON current_event.project_id = r.project_id AND current_event.run_id = r.id
        AND current_event.type = 'run.started'
      LEFT JOIN builds b ON b.project_id = r.project_id AND b.id = r.base_build_id
      LEFT JOIN snapshots s ON s.project_id = b.project_id AND s.id = b.snapshot_id
      WHERE r.id = $1 AND r.status = 'running'`,
    [runId],
  );
  const context = rows[0];
  if (!context) throw new DbError(409, '任务已结束或不存在。');
  const { prompt, answer, ...source } = context;
  return {
    ...source,
    prompt: answer ? prompt + '\n用户补充：' + answer : prompt,
    ...(answer ? { answer } : {}),
  };
}

// The provider can report usage after cancellation. Keep the spend without
// changing the run status, heartbeat, project cursor or any application data.
export async function recordUsage(pool: Pool, runId: string, usage: ModelUsage): Promise<void> {
  const { input, output, cacheRead, cacheWrite, costUsd } = usage;
  const counts = [input, output, cacheRead, cacheWrite];
  if (counts.some((n) => !Number.isSafeInteger(n) || n < 0) || !Number.isFinite(costUsd) || costUsd < 0) {
    throw new DbError(400, '模型用量无效。');
  }
  const result = await pool.query(
    `UPDATE runs SET model_calls = model_calls + 1,
       input_tokens = input_tokens + $2, output_tokens = output_tokens + $3,
       cache_read_tokens = cache_read_tokens + $4, cache_write_tokens = cache_write_tokens + $5,
       cost_usd = cost_usd + $6 WHERE id = $1`,
    [runId, ...counts, costUsd],
  );
  if (!result.rowCount) throw missing();
}

export async function heartbeat(pool: Pool, runId: string) {
  const result = await pool.query(
    `UPDATE runs SET heartbeat_at = clock_timestamp()
    WHERE id = $1 AND status = 'running'`,
    [runId],
  );
  return result.rowCount === 1;
}

export async function appendProgress(pool: Pool, runId: string, summary: string) {
  const content = text(summary, 1000, 'redact');
  return transaction(pool, async (client) => {
    const { rows } = await client.query<RunRow>(
      `
      UPDATE runs SET heartbeat_at = clock_timestamp()
      WHERE id = $1 AND status = 'running' RETURNING ${runFields}`,
      [runId],
    );
    if (!rows[0]) return false;
    await record(client, rows[0], 'run.progress', content);
    return true;
  });
}

async function storeBuild(client: PoolClient, run: RunRow, digest: string, snapshotDigest?: string) {
  let snapshotId: string | null = null;
  if (snapshotDigest) {
    const snapshot = await client.query<{ id: string }>(
      `WITH added AS (
           INSERT INTO snapshots(project_id, digest) VALUES ($1, $2)
           ON CONFLICT (project_id, digest) DO NOTHING RETURNING id
         )
         SELECT id FROM added UNION ALL
         SELECT id FROM snapshots WHERE project_id = $1 AND digest = $2`,
      [run.projectId, snapshotDigest],
    );
    snapshotId = snapshot.rows[0]!.id;
  }
  const builds = await client.query<BuildRow>(
    `
      INSERT INTO builds(project_id, run_id, digest, snapshot_id) VALUES ($1, $2, $3, $4)
      RETURNING ${buildFields}`,
    [run.projectId, run.id, digest, snapshotId],
  );
  const build = builds.rows[0]!;
  return build;
}

export async function finishBuild(
  pool: Pool,
  runId: string,
  { digest, snapshotDigest, summary }: { digest: string; snapshotDigest?: string; summary?: string },
): Promise<Build | null> {
  if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new DbError(400, '构建摘要无效。');
  if (
    snapshotDigest !== undefined &&
    (typeof snapshotDigest !== 'string' || !/^[a-f0-9]{64}$/.test(snapshotDigest))
  ) {
    throw new DbError(400, '源码摘要无效。');
  }
  const message = text(summary ?? '试用稿构建完成。', 1000, 'redact');
  return transaction(pool, async (client) => {
    const { rows } = await client.query<RunRow>(
      `
      UPDATE runs SET status = 'succeeded', finished_at = clock_timestamp()
      WHERE id = $1 AND status = 'running' AND frozen_checks IS NULL RETURNING ${runFields}`,
      [runId],
    );
    const run = rows[0];
    if (!run) return null;
    const build = await storeBuild(client, run, digest, snapshotDigest);
    await client.query('UPDATE projects SET working_build_id=$2 WHERE id=$1', [run.projectId, build.id]);
    await record(client, run, 'run.succeeded', message, { buildId: build.id, digest });
    return withDate(build);
  });
}

export async function failRun(pool: Pool, runId: string, safeError: string) {
  const reason = text(safeError, 1000, 'redact');
  return transaction(pool, async (client) => {
    const { rows } = await client.query<RunRow>(
      `
      UPDATE runs SET status = 'failed', error = $2, finished_at = clock_timestamp()
      WHERE id = $1 AND status = 'running' RETURNING ${runFields}`,
      [runId, reason],
    );
    if (!rows[0]) return false;
    await record(client, rows[0], 'run.failed', reason);
    return true;
  });
}

export async function recoverStaleRuns(pool: Pool, staleAfterMs = 60_000): Promise<string[]> {
  if (!Number.isInteger(staleAfterMs) || staleAfterMs < 1 || staleAfterMs > 2147483647) {
    throw new DbError(400, '任务超时时间无效。');
  }
  const reason = '任务中断，请重新尝试。';
  return transaction(pool, async (client) => {
    const { rows } = await client.query<RunRow>(
      `
      UPDATE runs SET status = 'interrupted', question=NULL, error = $2, finished_at = clock_timestamp()
      WHERE (status = 'running' AND heartbeat_at < clock_timestamp() - $1 * interval '1 millisecond')
         OR (status='waiting' AND invite_id IS NOT NULL AND
          (heartbeat_at < clock_timestamp() - interval '20 minutes' OR NOT EXISTS
           (SELECT 1 FROM proof_invites i WHERE i.id=runs.invite_id AND i.revoked_at IS NULL AND i.expires_at>clock_timestamp())))
      RETURNING ${runFields}`,
      [staleAfterMs, reason],
    );
    for (const run of rows) await record(client, run, 'run.interrupted', reason);
    return rows.map((run) => run.id);
  });
}

// Only the project owner may answer. One pending question per run gives each
// answer a single-use identity, even across retries from another tab.
const changed = () => new DbError(409, '任务状态已变化，请刷新后重试。');

export async function pauseRun(pool: Pool, runId: string, question: string, choices: string[]) {
  const content = text(question, 1000);
  if (!Array.isArray(choices) || choices.length > 12) throw new DbError(400, '选项数量无效。');
  const pending = { text: content, choices: choices.map((choice) => text(choice, 500)) };
  await transaction(pool, async (client) => {
    const { rows } = await client.query<RunRow>(
      `UPDATE runs SET status='waiting', heartbeat_at=clock_timestamp(), question=$2
        WHERE id=$1 AND status='running' AND frozen_checks IS NULL AND clarification IS NULL
        RETURNING ${runFields}`,
      [runId, pending],
    );
    if (!rows[0]) throw changed();
    // The live question is cleared on resume. Keep the original options on
    // this message only, even if the same run later pauses for design review.
    const extra = rows[0].design?.status === 'waiting' ? {} : { question: pending };
    await record(client, rows[0], 'run.waiting', content, extra);
  });
}

export async function answerRun(
  pool: Pool,
  projectId: string,
  token: string,
  runId: string,
  answer: string,
): Promise<Run> {
  if (!uuid.test(runId)) throw missing();
  const content = text(answer, 8000);
  return transaction(pool, async (client) => {
    await authorize(client, projectId, token);
    const { rows } = await client.query<RunRow>(
      `UPDATE runs SET status='running',question=NULL,clarification=$3,heartbeat_at=clock_timestamp()
       WHERE id=$1 AND project_id=$2 AND status='waiting'
         AND (metadata->'design'->>'status') IS DISTINCT FROM 'waiting' RETURNING ${runFields}`,
      [runId, projectId, content],
    );
    if (!rows[0]) {
      const existing = await client.query('SELECT 1 FROM runs WHERE id=$1 AND project_id=$2', [
        runId,
        projectId,
      ]);
      if (!existing.rowCount) throw missing();
      throw changed();
    }
    await record(client, rows[0], 'run.answered', content);
    return asRun(rows[0]);
  });
}

// A conversational reply has no build or acceptance state. It cannot bypass
// the review contract once generation has started.
export async function finishAnswer(pool: Pool, runId: string, answer: string) {
  const content = text(answer, 8000);
  await transaction(pool, async (client) => {
    const { rows } = await client.query<RunRow>(
      `UPDATE runs SET status='succeeded',finished_at=clock_timestamp()
       WHERE id=$1 AND status='running' AND frozen_checks IS NULL RETURNING ${runFields}`,
      [runId],
    );
    if (!rows[0]) throw changed();
    await record(client, rows[0], 'run.succeeded', content);
  });
}

export async function freezeChecks(pool: Pool, runId: string, checks: Check[]) {
  if (!Array.isArray(checks) || !checks.length || checks.length > 32)
    throw new DbError(400, '需要编号唯一的验收条件。');
  const plan = checks.map((check) => {
    if (
      !['amount', 'text', 'absent'].includes(check.comparison) ||
      typeof check.target !== 'string' ||
      check.target.length > 500 ||
      containsProviderKey(check.target) ||
      (check.comparison === 'amount' && !Number.isFinite(Number(check.expected)))
    )
      throw new DbError(400, '验收条件无效。');
    return {
      id: text(check.id, 100),
      action: text(check.action, 1000),
      target: check.target,
      expected: text(check.expected, 1000),
      comparison: check.comparison,
    };
  });
  if (new Set(plan.map((check) => check.id)).size !== plan.length)
    throw new DbError(400, '需要编号唯一的验收条件。');
  await transaction(pool, async (client) => {
    const { rows } = await client.query<RunRow>(
      `UPDATE runs SET frozen_checks=$2::jsonb,heartbeat_at=clock_timestamp()
       WHERE id=$1 AND status='running' AND frozen_checks IS NULL RETURNING ${runFields}`,
      [runId, JSON.stringify(plan)],
    );
    if (!rows[0]) throw changed();
    await record(
      client,
      rows[0],
      'run.checks',
      '已确定 ' + plan.length + ' 项验收条件，后续修复沿用同一标准。',
    );
  });
}

export async function lockedRun(client: PoolClient, runId: string, requireChecks = true) {
  // Read reports in a fresh statement after obtaining the lock. An earlier
  // writer may have committed a new attempt while FOR UPDATE was waiting.
  await client.query('SELECT id FROM runs WHERE id=$1 FOR UPDATE', [runId]);
  const { rows } = await client.query<RunRow>(`SELECT ${runFields} FROM runs WHERE id=$1`, [runId]);
  if (!rows[0] || (requireChecks && !rows[0].checks.length)) throw changed();
  return rows[0];
}

async function latestCandidate(client: PoolClient, run: RunRow) {
  const { rows } = await client.query<BuildRow>(
    `SELECT ${buildFields} FROM builds WHERE project_id=$1 AND run_id=$2
      ORDER BY created_at DESC,id DESC LIMIT 1`,
    [run.projectId, run.id],
  );
  return rows[0];
}

const digestPattern = /^[0-9a-f]{64}$/;
export async function addCandidate(
  pool: Pool,
  runId: string,
  { digest, snapshotDigest, summary }: { digest: string; snapshotDigest: string; summary: string },
): Promise<Build> {
  if (!digestPattern.test(digest) || !digestPattern.test(snapshotDigest))
    throw new DbError(400, '构建或源码摘要无效。');
  const content = text(summary, 1000, 'redact');
  return transaction(pool, async (client) => {
    const run = await lockedRun(client, runId);
    if (run.status !== 'running' || run.attempts.length >= 3) throw changed();
    const current = await latestCandidate(client, run);
    const last = run.attempts.at(-1);
    // An independent recording gets its own immutable build identity, but the
    // first review must be against the exact original HTML and source snapshot.
    if (run.action && !current) {
      const source = await client.query(
        `SELECT 1 FROM builds b JOIN snapshots s ON s.project_id=b.project_id AND s.id=b.snapshot_id
          WHERE b.project_id=$1 AND b.id=$2 AND b.digest=$3 AND s.digest=$4`,
        [run.projectId, run.baseBuildId, digest, snapshotDigest],
      );
      if (!source.rowCount) throw changed();
    }
    if (current && run.action === 'recheck') throw changed();
    // A second build is only a repair of an actual failure. A missing
    // recording must be retried against the exact same build.
    if (current && (last?.buildId !== current.id || last.status !== 'failed')) throw changed();
    const build = await storeBuild(client, run, digest, snapshotDigest);
    await record(client, run, 'run.candidate', content, { buildId: build.id, digest });
    return withDate(build);
  });
}

// Only trusted verifier output reaches this boundary. Revalidate the complete
// identity chain and the original assertions before issuing a version.
function matchesPlanPrefix(checks: Check[], attempt: Attempt) {
  return (
    attempt.steps.length <= checks.length &&
    attempt.steps.every((step, index) => {
      const check = checks[index];
      return step.checkId === check.id && step.expected === check.expected && step.action === check.action;
    })
  );
}

function hasConclusiveEvidence(checks: Check[], attempt: Attempt) {
  return (
    attempt.status !== 'unverified' &&
    validVisual(attempt) &&
    (attempt.status === 'failed' || attempt.visual?.status !== 'unverified') &&
    (attempt.status === 'failed') ===
      (attempt.steps.some((s) => s.status === 'failed') || attempt.visual?.status === 'failed') &&
    attempt.steps.length > 0 &&
    (checks.length === attempt.steps.length ||
      (attempt.status === 'failed' && attempt.steps.at(-1)?.status === 'unverified')) &&
    matchesPlanPrefix(checks, attempt) &&
    attempt.video &&
    digestPattern.test(attempt.video) &&
    Number.isFinite(attempt.durationMs) &&
    attempt.durationMs > 0 &&
    attempt.steps.every((step, index) => {
      const check = checks[index];
      return (
        (step.status === 'passed' ||
          step.status === 'failed' ||
          (attempt.status === 'failed' && step.status === 'unverified')) &&
        step.screenshot &&
        digestPattern.test(step.screenshot) &&
        Number.isFinite(step.atMs) &&
        step.atMs >= (index ? attempt.steps[index - 1].atMs : 0) &&
        step.atMs < attempt.durationMs &&
        step.actual.trim() !== '' &&
        (step.status === 'unverified' ||
          check.comparison !== 'amount' ||
          (Number.isFinite(Number(step.actual)) &&
            (step.status === 'passed') === (Number(step.actual) === Number(check.expected))))
      );
    })
  );
}

export async function recordAttempt(pool: Pool, runId: string, attempt: Attempt): Promise<Attempt> {
  const report = structuredClone(attempt);
  if (
    !uuid.test(report.buildId) ||
    !digestPattern.test(report.digest) ||
    !['passed', 'failed', 'unverified'].includes(report.status) ||
    !Array.isArray(report.steps) ||
    !validVisual(report) ||
    !Number.isFinite(report.durationMs) ||
    report.durationMs < 0 ||
    (report.video !== null && !digestPattern.test(report.video)) ||
    report.steps.some(
      (step) =>
        (step.screenshot !== null && !digestPattern.test(step.screenshot)) ||
        (step.issue !== undefined && (step.status !== 'unverified' || !stepIssues.includes(step.issue))) ||
        (step.retries !== undefined &&
          (!Number.isInteger(step.retries) || step.retries < 0 || step.retries > 3)) ||
        (step.judgment !== undefined &&
          (!step.judgment ||
            !digestPattern.test(step.judgment.before) ||
            !digestPattern.test(step.judgment.after) ||
            typeof step.judgment.reason !== 'string' ||
            !step.judgment.reason.trim() ||
            step.judgment.reason.length > 200)) ||
        !Number.isFinite(step.atMs) ||
        step.atMs < 0 ||
        typeof step.actual !== 'string' ||
        !['passed', 'failed', 'unverified'].includes(step.status),
    )
  )
    throw new DbError(400, '验收记录无效。');
  if (containsProviderKey(JSON.stringify(report))) throw new DbError(400, '验收记录包含疑似密钥。');
  return transaction(pool, async (client) => {
    const run = await lockedRun(client, runId);
    if (run.status !== 'running') throw changed();
    const current = await latestCandidate(client, run);
    if (
      !current ||
      current.id !== report.buildId ||
      current.digest !== report.digest ||
      run.attempts.some((a) => a.buildId === report.buildId)
    )
      throw changed();
    if (!matchesPlanPrefix(run.checks, report)) throw new DbError(409, '验收记录与冻结条件不一致。');
    // A failed verdict is permission to rewrite the app. Require the same
    // evidence as a pass so a bad recording never triggers a code repair.
    if (report.status !== 'unverified' && !hasConclusiveEvidence(run.checks, report)) {
      report.status = 'unverified';
      report.note = '检查未覆盖全部条件或证据不完整，保留为试用稿。';
    }
    await client.query(
      'INSERT INTO review_attempts(project_id,run_id,build_id,digest,report) VALUES ($1,$2,$3,$4,$5)',
      [run.projectId, runId, current.id, current.digest, report],
    );
    const label =
      report.status === 'passed'
        ? report.visual?.status === 'warning'
          ? '功能检查通过，视觉建议可在验收单中查看。'
          : '所有检查均符合预期。'
        : report.status === 'failed'
          ? report.visual?.status === 'failed'
            ? '发现影响使用的视觉问题。'
            : '发现与预期不符的结果。'
          : '部分条件尚未验证。';
    await record(client, run, 'run.attempt', label, { buildId: current.id, digest: current.digest });
    return report;
  });
}

export async function completeReview(
  pool: Pool,
  runId: string,
  buildId: string,
  summary: string,
): Promise<number | null> {
  const message = text(summary, 1000, 'redact');
  return transaction(pool, async (client) => {
    const run = await lockedRun(client, runId);
    const build = await latestCandidate(client, run);
    if (!build?.snapshotId || build.id !== buildId) throw changed();
    if (run.status === 'succeeded') return build.version;
    if (run.status !== 'running') throw changed();
    const last = run.attempts.at(-1);
    let version: number | null = null;
    // Retesting a saved version must not mint a duplicate or detach its original
    // passing evidence. A previously unapproved draft may earn its first version.
    const sameAccepted =
      run.action &&
      (
        await client.query(
          `SELECT 1 FROM accepted_versions WHERE project_id=$1 AND id=$2 AND build_id=$3
         AND snapshot_id=$4 AND digest=$5`,
          [run.projectId, run.baseVersionId, run.baseBuildId, build.snapshotId, build.digest],
        )
      ).rowCount;
    if (
      !sameAccepted &&
      last?.status === 'passed' &&
      last.buildId === build.id &&
      last.digest === build.digest &&
      hasConclusiveEvidence(run.checks, last)
    ) {
      // Keep the final version, its evidence and the project's current pointer
      // in one commit. Publishing is independent and never happens here.
      const project = await client.query(
        `SELECT p.id FROM projects p JOIN runs r ON r.project_id=p.id
         WHERE p.id=$1 AND r.id=$2 AND p.current_version_id IS NOT DISTINCT FROM r.expected_head_id
         FOR NO KEY UPDATE OF p`,
        [run.projectId, run.id],
      );
      if (!project.rowCount) throw changed();
      const saved = await client.query<{ id: string; number: number }>(
        `INSERT INTO versions(project_id,number,source_version_id,snapshot_id,build_id,acceptance_run_id)
         SELECT $1, COALESCE(max(number),0)+1, $2,$3,$4,$5 FROM versions WHERE project_id=$1
         RETURNING id,number`,
        [run.projectId, run.baseVersionId, build.snapshotId, build.id, run.id],
      );
      version = saved.rows[0].number;
      await client.query('UPDATE projects SET current_version_id=$2, working_build_id=$3 WHERE id=$1', [
        run.projectId,
        saved.rows[0].id,
        build.id,
      ]);
    } else if (!sameAccepted) {
      // Keep a failed branch visible for inspection without replacing the
      // user's working copy. A normal draft edit is still resumable as in M2.
      await client.query(
        'UPDATE projects SET working_build_id=$2 WHERE id=$1 AND working_build_id IS NOT DISTINCT FROM $3',
        [run.projectId, build.id, run.baseBuildId],
      );
    }
    await client.query("UPDATE runs SET status='succeeded',finished_at=clock_timestamp() WHERE id=$1", [
      runId,
    ]);
    await record(client, run, 'run.succeeded', message, { buildId: build.id, digest: build.digest });
    return version;
  });
}
