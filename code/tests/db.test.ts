import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import { isolatedPool } from './isolated-db.js';
import type { Attempt, Check } from '../server/acceptance/types.js';
import { migrations } from '../server/db/schema.js';
import {
  addCandidate,
  answerRun,
  completeReview,
  finishAnswer,
  freezeChecks,
  pauseRun,
  recordAttempt,
  type Build,
  appendProgress,
  cancelRun,
  createProject,
  DbError,
  failRun,
  finishBuild,
  heartbeat,
  listEvents,
  migrate,
  readProject,
  readRunContext,
  recordUsage,
  recoverStaleRuns,
  startRun,
} from '../server/db/index.js';

const connectionString = process.env.DATABASE_URL;
const opts = { skip: !connectionString && 'Set DATABASE_URL to run PostgreSQL integration tests' };
const digest = createHash('sha256').update('a test build').digest('hex');
const withCode = (statusCode: number) => (error: unknown) =>
  error instanceof DbError && error.statusCode === statusCode;

// An isolated schema per test prevents touching a project's real rows. A new
// pool can simulate an API restart without resetting PostgreSQL.
async function database(t: TestContext, applyMigrations = true) {
  const schema = 'proof_test_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString, max: 1 });
  const pools = new Set<Pool>();
  t.after(async () => {
    try {
      await Promise.all(Array.from(pools, (p) => p.end()));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  async function connect() {
    const pool = await isolatedPool(connectionString, schema);
    pools.add(pool);
    return pool;
  }
  const pool = await connect();
  if (applyMigrations) await Promise.all([migrate(pool), migrate(pool)]);
  return { pool, connect };
}

test(
  'project credentials never appear in read models and cannot cross project boundaries',
  opts,
  async (t) => {
    const { pool } = await database(t);
    const a = await createProject(pool, '周末咖啡摊');
    const b = await createProject(pool, '另一个项目');
    const run = await startRun(pool, { ...a, prompt: '请构建点单页' });
    const state = await readProject(pool, a.projectId, a.token);
    assert.deepEqual(Object.keys(state.project).sort(), ['createdAt', 'id', 'name']);
    assert.equal(JSON.stringify(state).includes(a.token), false);
    const { rows } = await pool.query('SELECT token_hash FROM projects WHERE id = $1', [a.projectId]);
    assert.deepEqual(rows[0].token_hash, createHash('sha256').update(a.token).digest());
    await assert.rejects(readProject(pool, a.projectId, b.token), withCode(404));
    await assert.rejects(readProject(pool, randomUUID(), b.token), withCode(404));
    await assert.rejects(readProject(pool, 'bad-id', b.token), withCode(404));
    await assert.rejects(listEvents(pool, a.projectId, b.token), withCode(404));
    await assert.rejects(cancelRun(pool, a.projectId, b.token, run.id), withCode(404));
    await assert.rejects(cancelRun(pool, b.projectId, b.token, run.id), withCode(404));
    await assert.rejects(cancelRun(pool, a.projectId, a.token, 'bad-id'), withCode(404));
    await assert.rejects(startRun(pool, { ...a, token: b.token, prompt: 'hello' }), withCode(404));
    await assert.rejects(startRun(pool, { ...a, prompt: 'a'.repeat(8001) }), withCode(400));
    await assert.rejects(createProject(pool, ' '), withCode(400));
    await assert.rejects(createProject(pool, 'a'.repeat(101)), withCode(400));
    for (const invalid of [NaN, 0.5, -1, 1e12]) {
      await assert.rejects(listEvents(pool, a.projectId, a.token, invalid), withCode(400));
    }
    assert.deepEqual(await listEvents(pool, b.projectId, b.token), []);
    assert.equal(await heartbeat(pool, run.id), true);
  },
);

test(
  'database admits one run across API pools and fences late writes after cancellation',
  opts,
  async (t) => {
    const { pool, connect } = await database(t);
    const other = await connect();
    const a = await createProject(pool, 'first');
    const b = await createProject(other, 'second');
    const results = await Promise.allSettled([
      startRun(pool, { ...a, prompt: 'build A' }),
      startRun(other, { ...b, prompt: 'build B' }),
    ]);
    const wins = results.filter((r) => r.status === 'fulfilled');
    const losses = results.filter((r) => r.status === 'rejected');
    assert.equal(wins.length, 1);
    assert.equal(losses.length, 1);
    assert.ok(withCode(409)(losses[0]!.reason));
    const run = wins[0]!.value;
    const [owner, idle] = run.projectId === a.projectId ? [a, b] : [b, a];
    assert.equal((await readProject(pool, idle.projectId, idle.token)).lastSeq, 0);
    const cancel = () => cancelRun(other, owner.projectId, owner.token, run.id);
    assert.equal((await cancel()).status, 'cancelled');
    assert.equal((await cancel()).status, 'cancelled');
    const next = await startRun(other, { ...idle, prompt: 'new request' });
    assert.equal(await heartbeat(pool, run.id), false);
    assert.equal(await finishBuild(pool, run.id, { digest }), null);
    assert.equal(await appendProgress(pool, run.id, 'too late'), false);
    assert.equal(await failRun(pool, run.id, 'too late'), false);
    assert.deepEqual(
      (await listEvents(pool, owner.projectId, owner.token)).map((e) => e.type),
      ['run.started', 'run.cancelled'],
    );
    assert.equal((await readProject(pool, owner.projectId, owner.token)).builds.length, 0);
    assert.equal(await failRun(other, next.id, '构建失败'), true);
    assert.equal((await readProject(pool, idle.projectId, idle.token)).runs[0]!.error, '构建失败');
  },
);

test(
  'ordered events, messages and trial builds survive reconnect without inventing a version',
  opts,
  async (t) => {
    const { pool, connect } = await database(t);
    const project = await createProject(pool, 'café');
    const { projectId, token } = project;
    const run = await startRun(pool, { ...project, prompt: '准备示例' });
    const initial = await readProject(pool, projectId, token);
    assert.equal(initial.lastSeq, 1);
    await Promise.all(['准备构建', '检查模板'].map((s) => appendProgress(pool, run.id, s)));
    await assert.rejects(finishBuild(pool, run.id, { digest: 'not a hash' }), withCode(400));
    const build = await finishBuild(pool, run.id, { digest });
    assert.ok(build);
    assert.equal(await finishBuild(pool, run.id, { digest }), null);
    await assert.rejects(cancelRun(pool, projectId, token, run.id), withCode(409));
    const fresh = await connect();
    await migrate(fresh);
    const state = await readProject(fresh, projectId, token);
    assert.equal(state.runs[0]!.status, 'succeeded');
    assert.ok(state.runs[0]!.finishedAt);
    assert.deepEqual(state.builds, [build]);
    assert.equal(state.lastSeq, 4);
    assert.equal(state.messages[0]!.role, 'user');
    assert.equal(state.messages[0]!.content, '准备示例');
    const events = await listEvents(fresh, projectId, token, initial.lastSeq);
    assert.deepEqual(
      events.map((e) => e.seq),
      [2, 3, 4],
    );
    assert.deepEqual(
      events.map((e) => e.type),
      ['run.progress', 'run.progress', 'run.succeeded'],
    );
    assert.deepEqual(
      events.map((e) => e.data.summary),
      state.messages.slice(1).map((m) => m.content),
    );
    assert.equal(events.at(-1)!.data.buildId, build.id);
    assert.deepEqual(await listEvents(fresh, projectId, token, state.lastSeq), []);
    assert.equal((await fresh.query('SELECT * FROM versions')).rowCount, 0);
    assert.equal((await fresh.query('SELECT * FROM snapshots')).rowCount, 0);
  },
);

test('restart only interrupts expired leases and an interrupted worker cannot finish', opts, async (t) => {
  const { pool, connect } = await database(t);
  const project = await createProject(pool, 'test');
  const { projectId, token } = project;
  const run = await startRun(pool, { ...project, prompt: 'start' });
  const fresh = await connect();
  const expire = () =>
    pool.query("UPDATE runs SET heartbeat_at = now() - interval '2 minutes' WHERE id = $1", [run.id]);
  await expire();
  assert.equal(await heartbeat(pool, run.id), true);
  assert.deepEqual(await recoverStaleRuns(fresh), []);
  await expire();
  const updates = await Promise.all([recoverStaleRuns(fresh), recoverStaleRuns(pool)]);
  assert.deepEqual(updates.flat(), [run.id]);
  const next = await startRun(fresh, { ...project, prompt: 'retry' });
  assert.equal(await finishBuild(pool, run.id, { digest }), null);
  assert.equal(await heartbeat(fresh, next.id), true);
  assert.deepEqual(
    (await readProject(fresh, projectId, token)).runs.map((r) => r.status),
    ['interrupted', 'running'],
  );
  assert.deepEqual(
    (await listEvents(fresh, projectId, token)).map((e) => e.type),
    ['run.started', 'run.interrupted', 'run.started'],
  );
});

test(
  'a failed event rolls back the entire completion and a cancel race has exactly one winner',
  opts,
  async (t) => {
    const { pool, connect } = await database(t);
    const worker = await connect();
    const project = await createProject(pool, 'atomic transitions');
    const { projectId, token } = project;
    const run = await startRun(pool, { ...project, prompt: 'build this' });
    // Force a failure after inserting the build but before committing its event.
    await pool.query("ALTER TABLE events ADD CONSTRAINT test_failure CHECK (type <> 'run.succeeded')");
    await assert.rejects(finishBuild(worker, run.id, { digest, snapshotDigest: digest }), { code: '23514' });
    assert.equal((await pool.query('SELECT * FROM snapshots')).rowCount, 0);
    const unchanged = await readProject(pool, projectId, token);
    assert.equal(unchanged.runs[0]!.status, 'running');
    assert.equal(unchanged.lastSeq, 1);
    assert.equal(unchanged.builds.length, 0);
    await pool.query('ALTER TABLE events DROP CONSTRAINT test_failure');

    const [completion, cancellation] = await Promise.allSettled([
      finishBuild(worker, run.id, { digest, snapshotDigest: digest }),
      cancelRun(pool, projectId, token, run.id),
    ]);
    assert.equal(completion.status, 'fulfilled');
    const state = await readProject(pool, projectId, token);
    assert.equal(state.lastSeq, 2);
    const final = state.runs[0]!.status;
    assert.equal((await pool.query('SELECT * FROM snapshots')).rowCount, completion.value ? 1 : 0);
    if (completion.value) {
      assert.equal(cancellation.status, 'rejected');
      assert.ok(withCode(409)(cancellation.reason));
      assert.equal(final, 'succeeded');
      assert.deepEqual(state.builds, [completion.value]);
    } else {
      assert.equal(cancellation.status, 'fulfilled');
      assert.equal(final, 'cancelled');
      assert.deepEqual(state.builds, []);
    }
    assert.equal((await listEvents(pool, projectId, token, 1))[0]!.type, 'run.' + final);
  },
);

test('version-one coffee projects survive migration and become eligible for AI edits', opts, async (t) => {
  const { pool, connect } = await database(t, false);
  await pool.query(migrations[0]!.sql);
  await pool.query(`CREATE TABLE proof_migrations (
    version integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
  ); INSERT INTO proof_migrations(version) VALUES (1)`);
  const a = await createProject(pool, '旧项目');
  const legacy = randomUUID();
  await pool.query(
    "INSERT INTO runs(id, project_id, status, finished_at) VALUES ($1, $2, 'succeeded', now())",
    [legacy, a.projectId],
  );
  const build = (
    await pool.query('INSERT INTO builds(project_id, run_id, digest) VALUES ($1, $2, $3) RETURNING id', [
      a.projectId,
      legacy,
      digest,
    ])
  ).rows[0];
  await Promise.all([migrate(pool), migrate(await connect())]);
  const state = await readProject(pool, a.projectId, a.token);
  assert.equal(state.builds[0]!.id, build.id);
  assert.equal(state.builds[0]!.snapshotId, null);
  assert.equal(state.runs[0]!.usage.calls, 0);
  const run = await startRun(pool, { ...a, prompt: '改价', baseBuildId: build.id });
  assert.deepEqual((await readRunContext(pool, run.id)).base, { id: build.id, snapshotDigest: null });
});

test('edits resume the last successful snapshot and reject stale or unrelated builds', opts, async (t) => {
  const { pool, connect } = await database(t);
  const a = await createProject(pool, '咖啡摊');
  const b = await createProject(pool, '看板');
  const source = createHash('sha256').update('source A').digest('hex');
  const first = await startRun(pool, { ...a, prompt: '咖啡菜单', baseBuildId: null });
  assert.deepEqual(await readRunContext(pool, first.id), {
    projectId: a.projectId,
    metadata: {},
    checks: [],
    baseVersionId: null,
    prompt: '咖啡菜单',
    base: null,
    history: [],
  });
  await assert.rejects(finishBuild(pool, first.id, { digest, snapshotDigest: '../bad' }), withCode(400));
  const v1 = await finishBuild(pool, first.id, { digest, snapshotDigest: source, summary: '已完成菜单。' });
  assert.ok(v1?.snapshotId);
  await assert.rejects(readRunContext(pool, first.id), withCode(409));
  const fresh = await connect();
  for (const [owner, baseBuildId] of [
    [a, null],
    [b, v1.id],
  ] as const) {
    await assert.rejects(startRun(fresh, { ...owner, prompt: '过期', baseBuildId }), withCode(409));
  }
  assert.equal((await readProject(pool, b.projectId, b.token)).runs.length, 0);
  const bRun = await startRun(pool, { ...b, prompt: '保密项目', baseBuildId: null });
  const other = await finishBuild(pool, bRun.id, { digest, snapshotDigest: source });
  assert.ok(other?.snapshotId);
  assert.notEqual(other.snapshotId, v1.snapshotId);
  await assert.rejects(
    pool.query('UPDATE builds SET snapshot_id = $1 WHERE id = $2', [other.snapshotId, v1.id]),
    { code: '23503' },
  );

  const edit = (prompt: string) => startRun(fresh, { ...a, prompt, baseBuildId: v1.id });
  const failed = await edit('忘记此请求');
  await failRun(fresh, failed.id, '未通过构建');
  const stopped = await edit('已取消请求');
  await cancelRun(pool, a.projectId, a.token, stopped.id);
  assert.equal(await finishBuild(fresh, stopped.id, { digest, snapshotDigest: digest }), null);
  const next = await edit('保留样式');
  assert.equal(next.baseBuildId, v1.id);
  assert.deepEqual(await readRunContext(pool, next.id), {
    projectId: a.projectId,
    metadata: {},
    checks: [],
    baseVersionId: null,
    prompt: '保留样式',
    history: ['咖啡菜单'],
    base: { id: v1.id, snapshotDigest: source },
  });
  const [published, stale] = await Promise.allSettled([
    finishBuild(pool, next.id, { digest, snapshotDigest: source }),
    edit('另一个标签页迟到'),
  ]);
  assert.equal(published.status, 'fulfilled');
  assert.ok(published.value);
  assert.equal(published.value.snapshotId, v1.snapshotId);
  assert.equal(stale.status, 'rejected');
  assert.ok(withCode(409)(stale.reason));
  await assert.rejects(edit('旧稿提交'), withCode(409));

  const state = await readProject(fresh, a.projectId, a.token);
  assert.deepEqual(state.builds, [v1, published.value]);
  assert.equal(state.messages[1]!.content, '已完成菜单。');
  assert.equal(state.runs.length, 4);
  assert.equal((await pool.query('SELECT * FROM versions')).rowCount, 0);
  assert.equal((await pool.query('SELECT * FROM snapshots')).rowCount, 2);
  const follow = await startRun(pool, { ...a, prompt: '再加一杯', baseBuildId: published.value.id });
  assert.deepEqual((await readRunContext(fresh, follow.id)).history, ['咖啡菜单', '保留样式']);
});

test('usage increments atomically and late metering cannot revive a cancelled run', opts, async (t) => {
  const { pool, connect } = await database(t);
  const a = await createProject(pool, '费用');
  const run = await startRun(pool, { ...a, prompt: '创建项目' });
  const usage = { input: 101, output: 53, cacheRead: 80, cacheWrite: 33, costUsd: 0.000000045 };
  const fresh = await connect();
  await Promise.all([recordUsage(pool, run.id, usage), recordUsage(fresh, run.id, usage)]);
  await cancelRun(pool, a.projectId, a.token, run.id);
  await recordUsage(fresh, run.id, usage);
  for (const invalid of [
    { costUsd: Infinity },
    { costUsd: -1 },
    { cacheRead: -5 },
    { input: 0.1 },
    { output: NaN },
  ]) {
    await assert.rejects(recordUsage(pool, run.id, { ...usage, ...invalid }), withCode(400));
  }
  await assert.rejects(recordUsage(pool, randomUUID(), usage), withCode(404));
  const state = await readProject(fresh, a.projectId, a.token);
  assert.deepEqual(state.runs[0]!.usage, {
    calls: 3,
    input: 303,
    output: 159,
    cacheRead: 240,
    cacheWrite: 99,
    costUsd: 0.000000135,
  });
  assert.equal(state.runs[0]!.status, 'cancelled');
  assert.equal(state.lastSeq, 2);
  await assert.rejects(readRunContext(pool, run.id), withCode(409));
});

const checks: Check[] = ['26', '45', '26'].map((expected, i) => ({
  id: 'c' + (i + 1),
  action: ['加一杯', '再加美式', '移除美式'][i],
  target: '应付',
  expected,
  comparison: 'amount',
}));
const candidate = (name: string) => ({
  summary: '可试用，正在检查。',
  digest: createHash('sha256')
    .update('build' + name)
    .digest('hex'),
  snapshotDigest: createHash('sha256')
    .update('source' + name)
    .digest('hex'),
});
const proof = (build: Build, failed = false): Attempt => ({
  buildId: build.id,
  digest: build.digest,
  video: digest,
  durationMs: 4000,
  steps: checks.map(({ id, action, expected }, i) => ({
    checkId: id,
    action,
    expected,
    actual: failed && i === 2 ? '21' : expected,
    status: failed && i === 2 ? 'failed' : 'passed',
    atMs: 1000 * (i + 1),
    screenshot: digest,
  })),
  status: failed ? 'failed' : 'passed',
  note: '',
});

test(
  'a paused question survives restart, holds the slot and accepts a single authorized answer',
  opts,
  async (t) => {
    const { pool, connect } = await database(t);
    const a = await createProject(pool, '咖啡摊');
    const b = await createProject(pool, '别的项目');
    const run = await startRun(pool, { ...a, prompt: '把拿铁改到 25 元' });
    const choices = ['燕麦拿铁', '抹茶拿铁'];
    await pauseRun(pool, run.id, '哪一款？', choices);
    const fresh = await connect();
    await fresh.query("UPDATE runs SET heartbeat_at=now()-interval '2 hours' WHERE id=$1", [run.id]);
    assert.deepEqual(await recoverStaleRuns(fresh), []);
    const waiting = (await readProject(fresh, a.projectId, a.token)).runs[0];
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.finishedAt, null);
    assert.deepEqual(waiting.question, { text: '哪一款？', choices });
    await assert.rejects(startRun(pool, { ...b, prompt: '插队' }), withCode(409));
    await assert.rejects(answerRun(fresh, a.projectId, b.token, run.id, '跨项目'), withCode(404));
    await assert.rejects(answerRun(fresh, b.projectId, b.token, run.id, '跨项目'), withCode(404));
    await assert.rejects(freezeChecks(fresh, run.id, checks), withCode(409));
    const answer = (p: Pool) => answerRun(p, a.projectId, a.token, run.id, choices[0]);
    const responses = await Promise.allSettled([answer(pool), answer(fresh)]);
    assert.equal(responses.filter((x) => x.status === 'fulfilled').length, 1);
    assert.ok(responses.some((x) => x.status === 'rejected' && withCode(409)(x.reason)));
    const resumed = await readRunContext(fresh, run.id);
    assert.equal(resumed.answer, choices[0]);
    assert.match(resumed.prompt, /25 元[\s\S]*燕麦拿铁/);
    assert.deepEqual(await recoverStaleRuns(fresh), []);
    await assert.rejects(pauseRun(fresh, run.id, '重复？', []), withCode(409));
    await finishAnswer(fresh, run.id, '收到。');
    const state = await readProject(fresh, a.projectId, a.token);
    assert.deepEqual(
      state.messages.map((m) => m.role),
      ['user', 'assistant', 'user', 'assistant'],
    );
    assert.equal(state.runs[0].question, null);
    assert.equal(state.runs[0].status, 'succeeded');
    assert.equal(state.builds.length, 0);
    const next = await startRun(pool, { ...a, prompt: '新的制作' });
    assert.deepEqual((await readRunContext(pool, next.id)).history, []);
    await pauseRun(pool, next.id, '补充？', []);
    await cancelRun(fresh, a.projectId, a.token, next.id);
    await assert.rejects(answerRun(pool, a.projectId, a.token, next.id, '迟到'), withCode(409));
    assert.equal((await startRun(pool, { ...b, prompt: '新项目' })).status, 'running');
  },
);

test(
  'a repair keeps frozen assertions, earlier evidence and one atomic accepted version',
  opts,
  async (t) => {
    const { pool, connect } = await database(t);
    const a = await createProject(pool, '修复满减');
    const read = () => readProject(pool, a.projectId, a.token);
    const run = await startRun(pool, { ...a, prompt: '满 50 减 5' });
    await assert.rejects(addCandidate(pool, run.id, candidate('bad')), withCode(409));
    await assert.rejects(freezeChecks(pool, run.id, []), withCode(400));
    await assert.rejects(freezeChecks(pool, run.id, [checks[0], checks[0]]), withCode(400));
    await assert.rejects(
      freezeChecks(pool, run.id, [checks[0], { ...checks[1], id: ' c1 ' }]),
      withCode(400),
    );
    await freezeChecks(pool, run.id, checks);
    await assert.rejects(freezeChecks(pool, run.id, checks.slice(0, 1)), withCode(409));
    await assert.rejects(finishAnswer(pool, run.id, '绕过检查'), withCode(409));
    assert.equal(await finishBuild(pool, run.id, { digest }), null);
    const first = await addCandidate(pool, run.id, candidate('first'));
    const staged = await read();
    assert.deepEqual(staged.builds, [first]);
    assert.deepEqual(staged.runs[0].checks, checks);
    assert.equal(staged.runs[0].status, 'running');
    await assert.rejects(addCandidate(pool, run.id, candidate('next')), withCode(409));
    const fake = proof(first);
    fake.steps[2].expected = '21';
    await assert.rejects(recordAttempt(pool, run.id, fake), withCode(409));
    const switched = proof(first);
    switched.steps[2].action = checks[0].action;
    await assert.rejects(recordAttempt(pool, run.id, switched), withCode(409));
    await assert.rejects(recordAttempt(pool, run.id, { ...proof(first), digest }), withCode(409));
    const fail = proof(first, true);
    await recordAttempt(pool, run.id, fail);
    await assert.rejects(recordAttempt(pool, run.id, proof(first)), withCode(409));
    const fixed = await addCandidate(pool, run.id, candidate('second'));
    await assert.rejects(completeReview(pool, run.id, first.id, '迟到结果'), withCode(409));
    await assert.rejects(recordAttempt(pool, run.id, proof(first)), withCode(409));
    const fresh = await connect();
    const attempts = await Promise.allSettled(
      [pool, fresh].map((p) => recordAttempt(p, run.id, proof(fixed))),
    );
    assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(attempts.some((r) => r.status === 'rejected' && withCode(409)(r.reason)));
    const finish = (p: Pool) => completeReview(p, run.id, fixed.id, '已修复并通过。');
    await pool.query("ALTER TABLE events ADD CONSTRAINT inject_failure CHECK(type<>'run.succeeded')");
    await assert.rejects(finish(fresh), { code: '23514' });
    assert.equal((await pool.query('SELECT * FROM versions')).rowCount, 0);
    assert.equal((await read()).runs[0].status, 'running');
    await pool.query('ALTER TABLE events DROP CONSTRAINT inject_failure');
    assert.deepEqual(await Promise.all([finish(fresh), finish(pool)]), [1, 1]);
    const state = await readProject(fresh, a.projectId, a.token);
    assert.deepEqual(state.builds, [{ ...fixed, version: 1 }]);
    assert.deepEqual(state.runs[0].attempts, [fail, proof(fixed)]);
    assert.equal(state.runs[0].status, 'succeeded');
    assert.equal(state.messages.filter((m) => m.content === '已修复并通过。').length, 1);
    const versions = await pool.query(
      'SELECT v.*,p.current_version_id,p.published_version_id FROM versions v JOIN projects p ON p.id=v.project_id',
    );
    assert.equal(versions.rowCount, 1);
    const v = versions.rows[0];
    assert.equal(v.current_version_id, v.id);
    assert.equal(v.published_version_id, null);
    assert.equal(v.build_id, fixed.id);
    assert.equal(v.snapshot_id, fixed.snapshotId);
    await assert.rejects(startRun(fresh, { ...a, prompt: '过期', baseBuildId: first.id }), withCode(409));
    const follow = await startRun(fresh, { ...a, prompt: '换底色', baseBuildId: fixed.id });
    assert.equal(
      (await readRunContext(fresh, follow.id)).base?.snapshotDigest,
      candidate('second').snapshotDigest,
    );
    await freezeChecks(pool, follow.id, checks);
    const newer = await addCandidate(pool, follow.id, candidate('next'));
    await recordAttempt(pool, follow.id, proof(newer));
    assert.equal(await completeReview(pool, follow.id, newer.id, '通过'), 2);
    assert.equal(
      (await pool.query('SELECT source_version_id FROM versions WHERE number=2')).rows[0].source_version_id,
      v.id,
    );
    assert.deepEqual(
      (await read()).builds.map((b) => b.version),
      [1, 2],
    );
  },
);

test(
  'incomplete, misaligned or contradictory evidence keeps a draft without advancing a version',
  opts,
  async (t) => {
    const { pool } = await database(t);
    const a = await createProject(pool, '未验证');
    const cases: ((a: Attempt) => void)[] = [
      (a) => {
        a.video = null;
      },
      (a) => {
        a.durationMs = 0;
      },
      (a) => {
        a.steps[2].screenshot = null;
      },
      (a) => {
        a.steps.pop();
      },
      (a) => {
        a.steps[2].actual = '21';
      },
      (a) => {
        a.steps[1].atMs = 4500;
      },
      (a) => {
        a.steps[2].atMs = a.durationMs;
      },
      (a) => {
        a.steps[1].status = 'unverified';
      },
      (a) => {
        a.status = 'failed'; // No failed step.
      },
      (a) => {
        a.status = 'failed';
        a.steps[2].status = 'failed'; // Actual amount still matches.
      },
      (a) => {
        a.status = 'failed';
        a.steps[2].status = 'failed';
        a.steps[2].actual = '21';
        a.video = null;
      },
    ];
    for (const [i, mutate] of cases.entries()) {
      const run = await startRun(pool, { ...a, prompt: '制作第 ' + i + ' 份' });
      await freezeChecks(pool, run.id, checks);
      const build = await addCandidate(pool, run.id, candidate('test' + i));
      const report = proof(build);
      mutate(report);
      const stored = await recordAttempt(pool, run.id, report);
      assert.equal(stored.status, 'unverified');
      await assert.rejects(addCandidate(pool, run.id, candidate('wrong')), withCode(409));
      assert.equal(await completeReview(pool, run.id, build.id, '证据不足。'), null);
      const state = await readProject(pool, a.projectId, a.token);
      assert.deepEqual(state.builds.at(-1), build);
      assert.equal(state.runs.at(-1)?.attempts[0].status, 'unverified');
    }
    assert.equal((await pool.query('SELECT * FROM versions')).rowCount, 0);
  },
);

test(
  'cancellation and stale recovery cannot replace a good build with an uncommitted candidate',
  opts,
  async (t) => {
    const { pool } = await database(t);
    const a = await createProject(pool, '已有稿件');
    const first = await startRun(pool, { ...a, prompt: '原稿' });
    const good = await finishBuild(pool, first.id, candidate('original'));
    assert(good);
    for (const stop of ['cancel', 'fail', 'interrupt']) {
      const run = await startRun(pool, { ...a, prompt: '试验', baseBuildId: good.id });
      await freezeChecks(pool, run.id, checks);
      const trial = await addCandidate(pool, run.id, candidate('trial'));
      await recordAttempt(pool, run.id, proof(trial));
      if (stop === 'cancel') await cancelRun(pool, a.projectId, a.token, run.id);
      if (stop === 'fail') await failRun(pool, run.id, '中断');
      if (stop === 'interrupt') {
        await pool.query("UPDATE runs SET heartbeat_at=now()-interval '2 minutes' WHERE id=$1", [run.id]);
        assert.deepEqual(await recoverStaleRuns(pool), [run.id]);
      }
      await assert.rejects(completeReview(pool, run.id, trial.id, '迟到'), withCode(409));
      const state = await readProject(pool, a.projectId, a.token);
      assert.deepEqual(state.builds, [good]);
      assert.equal(state.runs.at(-1)?.attempts[0].buildId, trial.id);
    }
    assert.equal((await pool.query('SELECT * FROM versions')).rowCount, 0);
  },
);

test('two repairs are the hard limit, with the final failed build available as a draft', opts, async (t) => {
  const { pool } = await database(t);
  const a = await createProject(pool, '超限');
  const run = await startRun(pool, { ...a, prompt: '调整' });
  await freezeChecks(pool, run.id, checks);
  const builds: Build[] = [];
  for (let i = 0; i < 3; i++) {
    const build = await addCandidate(pool, run.id, candidate('trial' + i));
    builds.push(build);
    await recordAttempt(pool, run.id, proof(build, true));
  }
  await assert.rejects(addCandidate(pool, run.id, candidate('extra')), withCode(409));
  assert.equal(await completeReview(pool, run.id, builds[2].id, '未通过。'), null);
  const state = await readProject(pool, a.projectId, a.token);
  assert.deepEqual(state.builds, [builds[2]]);
  assert.equal(state.runs[0].attempts.length, 3);
  assert.equal((await pool.query('SELECT * FROM versions')).rowCount, 0);
});

test(
  'cancellation or stale recovery racing a final commit leaves one consistent terminal state',
  opts,
  async (t) => {
    const { pool, connect } = await database(t);
    const other = await connect();
    for (const mode of ['cancel', 'recover']) {
      const owner = await createProject(pool, mode);
      const run = await startRun(pool, { ...owner, prompt: '验收' });
      await freezeChecks(pool, run.id, checks);
      const build = await addCandidate(pool, run.id, candidate(mode));
      await recordAttempt(pool, run.id, proof(build));
      if (mode === 'recover')
        await pool.query("UPDATE runs SET heartbeat_at=now()-interval '2 minutes' WHERE id=$1", [run.id]);
      const [stop, commit] = await Promise.allSettled([
        mode === 'cancel' ? cancelRun(pool, owner.projectId, owner.token, run.id) : recoverStaleRuns(pool),
        completeReview(other, run.id, build.id, '完成。'),
      ]);
      const state = await readProject(pool, owner.projectId, owner.token);
      const events = await listEvents(pool, owner.projectId, owner.token, 0);
      const versions = await pool.query(
        'SELECT v.id FROM versions v JOIN projects p ON p.current_version_id=v.id WHERE p.id=$1 AND v.acceptance_run_id=$2',
        [owner.projectId, run.id],
      );
      assert.equal(
        events.filter((e) => ['run.succeeded', 'run.cancelled', 'run.interrupted'].includes(e.type)).length,
        1,
      );
      if (commit.status === 'fulfilled') {
        assert.equal(commit.value, 1);
        assert.equal(state.runs[0].status, 'succeeded');
        assert.deepEqual(state.builds, [{ ...build, version: 1 }]);
        assert.equal(versions.rowCount, 1);
        if (mode === 'cancel') assert.ok(stop.status === 'rejected' && withCode(409)(stop.reason));
        else assert.ok(stop.status === 'fulfilled' && Array.isArray(stop.value) && !stop.value.length);
      } else {
        assert.ok(withCode(409)(commit.reason));
        assert.equal(stop.status, 'fulfilled');
        assert.equal(state.runs[0].status, mode === 'cancel' ? 'cancelled' : 'interrupted');
        assert.deepEqual(state.builds, []);
        assert.equal(versions.rowCount, 0);
      }
    }
  },
);

test(
  'projects with identical source and HTML digests cannot reuse each other’s build IDs or versions',
  opts,
  async (t) => {
    const { pool } = await database(t);
    const a = await createProject(pool, '甲');
    const b = await createProject(pool, '乙');
    const begin = async (owner: typeof a) => {
      const run = await startRun(pool, { ...owner, prompt: '同一份订单页' });
      await freezeChecks(pool, run.id, checks);
      return addCandidate(pool, run.id, candidate('shared'));
    };
    const first = await begin(a);
    await recordAttempt(pool, first.runId, proof(first));
    assert.equal(await completeReview(pool, first.runId, first.id, '通过'), 1);
    const second = await begin(b);
    assert.equal(first.digest, second.digest);
    assert.notEqual(first.snapshotId, second.snapshotId);
    await assert.rejects(recordAttempt(pool, second.runId, proof(first)), withCode(409));
    await assert.rejects(completeReview(pool, second.runId, first.id, '跨项目'), withCode(409));
    assert.equal(await completeReview(pool, second.runId, second.id, '无验收证据'), null);
    const state = await readProject(pool, b.projectId, b.token);
    assert.deepEqual(state.builds, [second]);
    assert.deepEqual(state.runs[0].attempts, []);
    assert.equal((await pool.query('SELECT * FROM versions WHERE project_id=$1', [b.projectId])).rowCount, 0);
  },
);
