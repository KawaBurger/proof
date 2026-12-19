import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';

// Monetary amounts are whole millionths of a yuan. An unresolved request
// always consumes its full reservation, even after a restart or cancellation.
export const budgetSchema = `
  CREATE TABLE proof_controls (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    paid boolean NOT NULL DEFAULT true,
    images boolean NOT NULL DEFAULT true,
    tasks boolean NOT NULL DEFAULT true,
    run_limit_fen integer NOT NULL DEFAULT 200 CHECK (run_limit_fen >= 0),
    day_limit_fen integer NOT NULL DEFAULT 1000 CHECK (day_limit_fen >= 0),
    total_limit_fen integer NOT NULL DEFAULT 3000 CHECK (total_limit_fen >= 0)
  );
  INSERT INTO proof_controls DEFAULT VALUES;
  CREATE TABLE proof_charges (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL REFERENCES runs(id),
    provider text NOT NULL CHECK (provider IN ('deepseek', 'qwen')),
    created_at timestamptz NOT NULL,
    reserved_micro integer NOT NULL CHECK (reserved_micro > 0),
    used_micro integer NOT NULL,
    state text NOT NULL DEFAULT 'held',
    CHECK ((state IN ('held','unknown') AND used_micro=reserved_micro)
        OR (state='rejected' AND used_micro=0)
        OR (state='settled' AND used_micro>0))
  );
  CREATE INDEX proof_charges_run ON proof_charges(run_id);
`;

type Controls = {
  paid: boolean;
  images: boolean;
  tasks: boolean;
  runLimitFen: number;
  dayLimitFen: number;
  totalLimitFen: number;
};
type Usage = {
  dayUsedMicro: number;
  totalUsedMicro: number;
  heldMicro: number;
};
const controls = `SELECT paid, images, tasks, run_limit_fen AS "runLimitFen",
  day_limit_fen AS "dayLimitFen", total_limit_fen AS "totalLimitFen"
  FROM proof_controls WHERE singleton`;
const totals = `COALESCE(sum(used_micro),0)::float8 AS "totalUsedMicro",
  COALESCE(sum(used_micro) FILTER (WHERE state IN ('held','unknown')),0)::float8 AS "heldMicro",
  COALESCE(sum(used_micro) FILTER (WHERE (created_at AT TIME ZONE 'Asia/Shanghai')::date =
    (statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date),0)::float8 AS "dayUsedMicro"`;

export class BudgetError extends Error {}

export async function budgetStatus(pool: Pool) {
  const { rows } = await pool.query<Controls & Usage>(
    `SELECT * FROM (${controls}) c CROSS JOIN (SELECT ${totals} FROM proof_charges) u`,
  );
  if (!rows[0]) throw new BudgetError('费用保护配置缺失。');
  return rows[0];
}

const scope = new AsyncLocalStorage<{ pool: Pool; id: string }>();
export function withRunBudget<T>(pool: Pool, id: string, fn: () => Promise<T>) {
  return scope.run({ pool, id }, fn);
}

async function checkRun(client: PoolClient, id: string) {
  const { rows } = await client.query<{ invite_id: string | null }>(
    "SELECT invite_id FROM runs WHERE id=$1 AND status='running' FOR SHARE",
    [id],
  );
  if (!rows[0]) throw new BudgetError('任务已结束，已停止付费调用。');
  if (rows[0].invite_id !== null) {
    const invite = await client.query(
      `SELECT 1 FROM proof_invites
       WHERE id=$1 AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE`,
      [rows[0].invite_id],
    );
    if (!invite.rowCount) throw new BudgetError('邀请已失效，已停止付费调用。');
  }
}

// Call settle(0) only for a definite rejection. An absent amount is unknown.
export type Settle = (micro?: number) => Promise<void>;

export async function reserveCharge(
  provider: 'deepseek' | 'qwen',
  micro: number,
): Promise<Settle | undefined> {
  const run = scope.getStore();
  if (!run) {
    if (
      process.env.PROOF_MODE === 'public' ||
      process.env.PROOF_MODE === 'invite' ||
      process.env.NODE_ENV === 'production'
    )
      throw new BudgetError('无法核验任务预算，已停止付费调用。');
    return;
  }
  if (!Number.isSafeInteger(micro) || micro <= 0) throw new BudgetError('无法核算请求费用。');
  // Migration definitions import budgetSchema, so defer the reverse dependency.
  const { transaction } = await import('./db/index.js');
  const { pool, id } = run;
  let chargeId: string;
  try {
    chargeId = await transaction(pool, async (client) => {
      // Use a second statement *after* taking the lock. Its READ COMMITTED
      // snapshot includes reservations just committed by another worker.
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED; SET LOCAL synchronous_commit = on');
      const c = (await client.query<Controls>(controls + ' FOR UPDATE')).rows[0];
      if (!c?.paid) throw new BudgetError('付费调用已暂停。');
      if (provider === 'qwen' && !c.images) throw new BudgetError('生图服务已暂停。');
      await checkRun(client, id);
      const { rows } = await client.query<Usage & { at: Date; runUsedMicro: number }>(
        `SELECT statement_timestamp() AS at, ${totals},
          COALESCE(sum(used_micro) FILTER (WHERE run_id=$1),0)::float8 AS "runUsedMicro"
         FROM proof_charges`,
        [id],
      );
      const u = rows[0];
      if (u.runUsedMicro + micro > c.runLimitFen * 10_000) throw new BudgetError('本次任务预算不足。');
      if (u.dayUsedMicro + micro > c.dayLimitFen * 10_000) throw new BudgetError('今日预算不足。');
      if (u.totalUsedMicro + micro > c.totalLimitFen * 10_000) throw new BudgetError('累计预算不足。');
      const result = await client.query<{ id: string }>(
        `INSERT INTO proof_charges (run_id,provider,created_at,reserved_micro,used_micro)
         VALUES ($1,$2,$3,$4,$4) RETURNING id`,
        [id, provider, u.at, micro],
      );
      return result.rows[0].id;
    });
  } catch (error) {
    if (error instanceof BudgetError) throw error;
    throw new BudgetError('无法核验预算，已停止付费调用。');
  }
  return async (actual) => {
    const state = actual === undefined ? 'unknown' : actual === 0 ? 'rejected' : 'settled';
    const used = actual ?? micro;
    if (!Number.isSafeInteger(used) || used < 0) throw new BudgetError('用量无效，已保留预估金额。');
    try {
      await transaction(pool, async (client) => {
        // If a provider ever exceeds the conservative bound, record the
        // overage and stop subsequent calls pending operator review.
        if (used > micro) await client.query('UPDATE proof_controls SET paid=false WHERE singleton');
        const result = await client.query(
          `UPDATE proof_charges SET state=$2, used_micro=$3 WHERE id=$1 AND state='held'`,
          [chargeId, state, used],
        );
        if (!result.rowCount) throw new Error();
      });
    } catch {
      throw new BudgetError('费用记录失败，已保留预估金额。');
    }
    if (used > micro) throw new BudgetError('费用超过预估，已暂停付费调用。');
  };
}
