import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { fauxAssistantMessage, normalizeContext } from '@earendil-works/pi-ai';
import { Pool } from 'pg';
import { choose } from '../server/acceptance/agent.js';
import { issueInvite, revokeInvite } from '../server/access.js';
import { createGenerator } from '../server/agent/generate.js';
import {
  budgetFailure,
  charge,
  planPro,
  deepSeek,
  flash,
  deepSeekCostMicro,
  deepSeekReservation,
} from '../server/agent/provider.js';
import { budgetStatus, reserveCharge, withRunBudget } from '../server/budget.js';
import { cancelRun, createProject, migrate, startRun } from '../server/db/index.js';
import { ImageProviderError } from '../server/images/providers.js';
import { mediaJob } from '../server/images/service.js';
import { isolatedPool } from './isolated-db.js';

const connectionString = process.env.DATABASE_URL;
const db = { skip: !connectionString && 'Set DATABASE_URL to run PostgreSQL integration tests' };
async function fixture(t: TestContext) {
  const schema = 'budget_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString, max: 1 });
  const pools: Pool[] = [];
  t.after(async () => {
    try {
      await Promise.all(pools.map((pool) => pool.end()));
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  async function connect() {
    const pool = await isolatedPool(connectionString, schema);
    pools.push(pool);
    return pool;
  }
  const pool = await connect();
  await migrate(pool);
  const owner = await createProject(pool, '费用测试');
  const { id } = await startRun(pool, { ...owner, prompt: '测试' });
  const reserve = (micro: number, p = pool) => withRunBudget(p, id, () => reserveCharge('deepseek', micro));
  return { pool, owner, id, reserve, connect };
}

const provider = deepSeek('only-a-test-credential');
async function completion() {
  const context = normalizeContext({ messages: [{ role: 'user', content: '测试', timestamp: 1 }] });
  return (await provider(flash, context)).result();
}

test('Flash reserves a bounded prompt, one real picture and all output at peak rates', () => {
  const request = (content: unknown) =>
    JSON.stringify({
      model: flash.id,
      max_tokens: flash.maxTokens,
      messages: [{ role: 'user', content }],
    });
  const large = 'data:image/webp;base64,' + 'A'.repeat(400_000);
  const image = { type: 'image_url', image_url: { url: large } };
  assert.throws(() => deepSeekReservation(request(large)));
  assert.throws(() => deepSeekReservation(request([image, image])));
  assert.throws(() => deepSeekReservation(request('文'.repeat(66_000))));
  const upper = deepSeekReservation(request([image, { type: 'text', text: '文'.repeat(60_000) }]));
  assert.ok(upper > 180_000 * 2 + 9000 * 8 && upper < 500_000);
  const usage = {
    ...fauxAssistantMessage('x').usage,
    input: 100,
    cacheRead: 26,
    cacheWrite: 2,
    output: 3,
    totalTokens: 131,
  };
  assert.equal(deepSeekCostMicro(usage), 230);
  assert.equal(deepSeekCostMicro({ ...usage, totalTokens: 0 }), undefined);
  assert.equal(deepSeekCostMicro({ ...usage, input: -1 }), undefined);
  assert.equal(deepSeekCostMicro({ ...usage, output: 0, totalTokens: 128 }), undefined);
});

test('plan recovery uses Pro pricing, with no photos or cross-model reservations', () => {
  const usage = {
    ...fauxAssistantMessage('x').usage,
    input: 100,
    output: 3,
    cacheRead: 26,
    cacheWrite: 2,
    totalTokens: 131,
  };
  assert.equal(deepSeekCostMicro(usage, 'planRetry'), 102 * 9 + 3 * 27 + 8);
  const usd = charge(usage, new Date('2026-12-21T03:00Z'), planPro).costUsd;
  assert.ok(Math.abs(usd - (102 * 1.32 + 3 * 3.96 + 26 * 0.044) / 1e6) < 1e-12);
  const request = (content: unknown) =>
    JSON.stringify({
      model: planPro.id,
      max_tokens: planPro.maxTokens,
      messages: [{ role: 'user', content }],
    });
  const body = request('生成验收条件');
  assert.equal(
    deepSeekReservation(body, 'planRetry'),
    (Buffer.byteLength(body) + 8192) * 9 + planPro.maxTokens * 27,
  );
  assert.throws(() => deepSeekReservation(body));
  assert.throws(() => deepSeekReservation(body, 'visual'));
  const picture = { type: 'image_url', image_url: { url: 'data:image/webp;base64,AAAA' } };
  assert.throws(() => deepSeekReservation(request([picture]), 'planRetry'));
});

test('deployed providers fail closed without a run context, before any HTTP request', async (t) => {
  const old = process.env.PROOF_MODE;
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('must not send');
  });
  try {
    for (const mode of ['public', 'invite']) {
      process.env.PROOF_MODE = mode;
      await assert.rejects(reserveCharge('qwen', 100_000), /预算/);
      const result = await completion();
      assert.match(budgetFailure(result)?.message ?? '', /预算/);
    }
    assert.equal(network.mock.callCount(), 0);
  } finally {
    if (old === undefined) delete process.env.PROOF_MODE;
    else process.env.PROOF_MODE = old;
  }
});

test('concurrent pools share the exact run ceiling and reconnects retain unresolved spend', db, async (t) => {
  const { pool, reserve, connect } = await fixture(t);
  assert.deepEqual(await budgetStatus(pool), {
    paid: true,
    images: true,
    tasks: true,
    runLimitFen: 200,
    dayLimitFen: 1000,
    totalLimitFen: 3000,
    dayUsedMicro: 0,
    totalUsedMicro: 0,
    heldMicro: 0,
  });
  const other = await connect();
  const calls = await Promise.allSettled(
    Array.from({ length: 15 }, (_, i) => reserve(200_000, i % 2 ? pool : other)),
  );
  const successful = calls.filter((x) => x.status === 'fulfilled');
  assert.equal(successful.length, 10);
  await assert.rejects(reserve(1), /任务预算/);
  await successful[0].value!(0);
  await successful[1].value!(20_000);
  await successful[2].value!();
  await assert.rejects(successful[2].value!(0));
  const restored = await connect();
  const status = await budgetStatus(restored);
  assert.equal(status.heldMicro, 1_600_000);
  assert.equal(status.totalUsedMicro, 1_620_000);
  await reserve(380_000, restored);
  await assert.rejects(reserve(1, other), /任务预算/);
});

test(
  'nine pictures, repeated model turns and a large visual follow-up fit after metered settlement',
  db,
  async (t) => {
    const { pool, id, reserve } = await fixture(t);
    await withRunBudget(pool, id, async () => {
      for (let i = 0; i < 9; i++) {
        const settle = await reserveCharge('qwen', 100_000);
        await settle!(100_000);
      }
      // Approximate a longer-than-typical edit and review sequence. The
      // conservative cap is reserved for each call and released only on usage.
      const maxRequest = deepSeekReservation(
        JSON.stringify({
          model: flash.id,
          max_tokens: flash.maxTokens,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'A'.repeat(195_000) },
                { type: 'image_url', image_url: { url: 'data:image/webp;base64,' + 'A'.repeat(409_600) } },
              ],
            },
          ],
        }),
      );
      for (let i = 0; i < 24; i++) {
        const settle = await reserve(maxRequest);
        await settle!(20_000);
      }
      assert.equal((await budgetStatus(pool)).totalUsedMicro, 1_380_000);
    });
  },
);

test(
  'Shanghai midnight resets only day spend, and cancellation fences new calls but allows late settlement',
  db,
  async (t) => {
    const { pool, reserve, owner, id } = await fixture(t);
    await pool.query('UPDATE proof_controls SET day_limit_fen=10,total_limit_fen=15');
    const finish = await reserve(100_000);
    await assert.rejects(reserve(1), /今日预算/);
    await pool.query(`UPDATE proof_charges SET created_at =
    (date_trunc('day', now() AT TIME ZONE 'Asia/Shanghai') - interval '1 second') AT TIME ZONE 'Asia/Shanghai'`);
    assert.equal((await budgetStatus(pool)).dayUsedMicro, 0);
    await reserve(50_000);
    await assert.rejects(reserve(1), /累计预算/);
    await cancelRun(pool, owner.projectId, owner.token, id);
    await assert.rejects(reserve(1), /任务已结束/);
    await finish!(42);
    assert.equal((await budgetStatus(pool)).totalUsedMicro, 50_042);
    const next = await startRun(pool, { ...owner, prompt: '新任务' });
    await assert.rejects(
      withRunBudget(pool, next.id, () => reserveCharge('qwen', 100_000)),
      /今日预算/,
    );
  },
);

test('revocation, expiration, broken controls and an overrun block future paid requests', db, async (t) => {
  const { pool, reserve, id } = await fixture(t);
  const invite = await issueInvite(pool, 1, 1, 10);
  await pool.query('UPDATE runs SET invite_id=$1 WHERE id=$2', [invite.id, id]);
  const finish = await reserve(100_000);
  await revokeInvite(pool, invite.id);
  await assert.rejects(reserve(1), /邀请已失效/);
  await pool.query("UPDATE proof_invites SET revoked_at=NULL,expires_at=now()-interval '1 second'");
  await assert.rejects(reserve(1), /邀请已失效/);
  await assert.rejects(finish!(100_001), /费用超过预估/);
  assert.equal((await budgetStatus(pool)).paid, false);
  assert.equal((await budgetStatus(pool)).totalUsedMicro, 100_001);
  await assert.rejects(reserve(1), /已暂停/);
  await pool.query('DELETE FROM proof_controls');
  await assert.rejects(reserve(1));
  await assert.rejects(budgetStatus(pool));
});

test(
  'real Pi transport with mocked SSE checks before sending and closes only confirmed charges',
  db,
  async (t) => {
    const { pool, id } = await fixture(t);
    let calls = 0;
    const held: number[] = [];
    t.mock.method(globalThis, 'fetch', async () => {
      held.push((await budgetStatus(pool)).heldMicro);
      calls++;
      if (calls === 3) return new Response('{}', { status: 401 });
      if (calls === 4) throw new Error('transport failure');
      const event = {
        id: 'mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage:
          calls === 1
            ? { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 25 }
            : undefined,
      };
      return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });
    await withRunBudget(pool, id, async () => {
      assert.equal((await completion()).stopReason, 'stop');
      assert.equal((await budgetStatus(pool)).totalUsedMicro, 231);
      assert.equal((await completion()).stopReason, 'stop');
      assert.equal((await completion()).stopReason, 'error');
      assert.equal((await completion()).stopReason, 'error');
      assert.equal(calls, 4);
      assert.ok(held.every((amount) => amount >= 9000 * 8));
      const states = await pool.query('SELECT state, used_micro FROM proof_charges ORDER BY created_at');
      assert.deepEqual(
        states.rows.map((x) => x.state),
        ['settled', 'unknown', 'rejected', 'unknown'],
      );
      assert.equal(states.rows[2].used_micro, 0);
      assert.equal((await budgetStatus(pool)).heldMicro, held[3]);
      await pool.query('UPDATE proof_controls SET paid=false');
      const ctx = { signal: new AbortController().signal, usage: async () => {} };
      await assert.rejects(choose(provider, ctx, '测试', {}, []), /付费调用已暂停/);
      await assert.rejects(
        createGenerator(provider)({
          ...ctx,
          prompt: '制作小程序',
          history: [],
          initial: {},
          progress: async () => {},
          compile: async () => {
            throw new Error('unexpected build');
          },
        }),
        /付费调用已暂停/,
      );
      assert.equal(calls, 4);
      await pool.query('DROP TABLE proof_charges');
      await pool.query('UPDATE proof_controls SET paid=true');
      assert.match(budgetFailure(await completion())?.message ?? '', /无法核验预算/);
      assert.equal(calls, 4);
    });
  },
);

test(
  'Qwen reserves before the draw, honors the image switch, and cannot repeat an unknown result',
  db,
  async (t) => {
    const { pool, owner, id } = await fixture(t);
    let calls = 0;
    const held: number[] = [];
    const job = mediaJob({
      pool,
      id,
      projectId: owner.projectId,
      prompt: '咖啡',
      meta: { assets: true },
      store: { save: async () => 'a'.repeat(64), read: async () => Buffer.alloc(0) },
      api: {
        draw: async () => {
          held.push((await budgetStatus(pool)).heldMicro);
          if (++calls === 1) throw new Error('transport');
          if (calls === 2) throw new ImageProviderError('refused', true);
          return { bytes: Buffer.alloc(0) };
        },
      },
      signal: new AbortController().signal,
      usage: async () => {},
      progress: async () => {},
    });
    const draw = (title: string) => job.tools[0].execute('test', { title, description: '手绘' });
    await withRunBudget(pool, id, async () => {
      // A stale in-memory opt-in cannot grant permission on its own.
      await draw('未授权');
      assert.equal(calls, 0);
      await pool.query(`UPDATE runs SET metadata = metadata || '{"assets":true}'::jsonb WHERE id=$1`, [id]);
      await pool.query('UPDATE proof_controls SET images=false');
      await draw('咖啡');
      assert.equal(calls, 0);
      await pool.query('UPDATE proof_controls SET images=true');
      for (const name of ['拿铁', '拿铁', '抹茶', '抹茶']) await draw(name);
    });
    assert.deepEqual(held, [100_000, 200_000, 200_000]);
    const status = await budgetStatus(pool);
    assert.equal(status.heldMicro, 100_000);
    assert.equal(status.totalUsedMicro, 200_000);
  },
);
