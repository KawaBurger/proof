import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { Pool } from 'pg';
import {
  addCandidate,
  answerRun,
  cancelRun,
  completeReview,
  createProject,
  DbError,
  freezeChecks,
  listEvents,
  migrate,
  pauseRun,
  readProject,
  readRunContext,
  recordAttempt,
  startRun,
  type Version,
} from '../server/db/index.js';
import { publishVersion, resolvePublication, restoreVersion, unpublishVersion } from '../server/versions.js';
import { isolatedPool } from './isolated-db.js';

const connectionString = process.env.DATABASE_URL;
const opts = { skip: !connectionString && 'Set DATABASE_URL to run PostgreSQL integration tests' };
const withCode = (statusCode: number) => (e: unknown) => e instanceof DbError && e.statusCode === statusCode;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const check = { id: 'c1', action: '核对金额', comparison: 'amount' as const, target: '应付', expected: '25' };

async function setup(t: TestContext) {
  const schema = 'proof_versions_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString, max: 1 });
  const pools: Pool[] = [];
  t.after(async () => {
    try {
      await Promise.all(pools.map((p) => p.end()));
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  const connect = async () => {
    const pool = await isolatedPool(connectionString, schema);
    pools.push(pool);
    await migrate(pool);
    return pool;
  };
  const pool = await connect();
  const owner = await createProject(pool, '周末咖啡摊');
  const { projectId, token } = owner;
  const read = (db = pool) => readProject(db, projectId, token);
  const begin = (prompt: string, from?: Version) =>
    startRun(pool, { ...owner, prompt, fromVersionId: from?.id, baseBuildId: from?.buildId });
  async function review(runId: string, name: string, passed = true) {
    await freezeChecks(pool, runId, [check]);
    const build = await addCandidate(pool, runId, {
      digest: digest('html-' + name),
      snapshotDigest: digest('src-' + name),
      summary: name,
    });
    const status = passed ? 'passed' : 'failed';
    await recordAttempt(pool, runId, {
      buildId: build.id,
      digest: build.digest,
      video: digest('video'),
      durationMs: 1000,
      status,
      steps: [
        {
          action: check.action,
          checkId: check.id,
          expected: check.expected,
          actual: passed ? check.expected : '21',
          atMs: 250,
          status,
          screenshot: digest('png'),
        },
      ],
      note: '',
    });
    return build;
  }
  async function save(name: string, source?: Version) {
    const run = await begin(name, source);
    const build = await review(run.id, name);
    const number = await completeReview(pool, run.id, build.id, '通过');
    const result = (await read()).versions.at(-1)!;
    assert.equal(result.number, number);
    return result;
  }
  return { pool, owner, read, connect, begin, review, save, projectId, token };
}

test('editing V2 while V4 is current leaves V3 live and forks only the V2 conversation', opts, async (t) => {
  const { pool, projectId, token, read, begin, review, save, connect } = await setup(t);
  const first = await save('订单页');
  const second = await save('修改菜单');
  const third = await save('调整海报');
  const fourth = await save('调整满减');
  const { publicationKey } = await publishVersion(pool, projectId, token, third.id);
  const run = await begin('从第二版改标题', second);
  const fresh = await connect();
  const context = await readRunContext(fresh, run.id);
  assert.deepEqual(context.history, ['订单页', '修改菜单']);
  assert.equal(context.baseVersionId, second.id);
  assert.deepEqual(context.base, { id: second.buildId, snapshotDigest: digest('src-修改菜单') });
  const { rows } = await fresh.query('SELECT expected_head_id FROM runs WHERE id=$1', [run.id]);
  assert.equal(rows[0].expected_head_id, fourth.id);
  const pending = await review(run.id, '改标题');
  assert.equal((await read()).currentVersionId, fourth.id);
  assert.equal(await completeReview(fresh, run.id, pending.id, '通过'), 5);
  const state = await read(fresh);
  assert.deepEqual(state.versions.slice(0, 4), [first, second, third, fourth]);
  const fifth = state.versions[4];
  assert.equal(fifth.sourceVersionId, second.id);
  assert.equal(fifth.restored, false);
  assert.equal(state.workingBuildId, pending.id);
  assert.equal(state.currentVersionId, fifth.id);
  assert.equal(state.publishedVersionId, third.id);
  assert.equal(await resolvePublication(fresh, publicationKey), digest('html-调整海报'));
  const next = await begin('换字体');
  assert.deepEqual((await readRunContext(pool, next.id)).history, ['订单页', '修改菜单', '从第二版改标题']);
});

test(
  'restore reuses immutable proof, rejects stale retries and becomes the editable draft',
  opts,
  async (t) => {
    const { pool, projectId, token, owner, read, save, connect } = await setup(t);
    const first = await save('原版');
    const second = await save('改版');
    const { publicationKey } = await publishVersion(pool, projectId, token, second.id);
    const fresh = await connect();
    const before = await read();
    const restore = (db: Pool) => restoreVersion(db, projectId, token, first.id, second.id);
    const results = await Promise.allSettled([restore(pool), restore(fresh)]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert(results.some((r) => r.status === 'rejected' && withCode(409)(r.reason)));
    const after = await read(fresh);
    const restored = after.versions[2];
    assert.equal(restored.number, 3);
    assert.equal(restored.restored, true);
    assert.equal(restored.sourceVersionId, first.id);
    assert.equal(restored.buildId, first.buildId);
    assert.equal(after.currentVersionId, restored.id);
    assert.equal(after.workingBuildId, first.buildId);
    assert.deepEqual(after.builds, before.builds);
    assert.deepEqual(after.runs, before.runs);
    assert.equal(after.publishedVersionId, second.id);
    assert.equal(await resolvePublication(pool, publicationKey), digest('html-改版'));
    assert.equal((await pool.query('SELECT 1 FROM snapshots')).rowCount, 2);
    const again = await restoreVersion(pool, projectId, token, restored.id, restored.id);
    assert.equal(again.sourceVersionId, restored.id);
    assert.equal(again.buildId, first.buildId);
    await assert.rejects(
      startRun(pool, { ...owner, prompt: '过期', baseBuildId: second.buildId }),
      withCode(409),
    );
    const run = await startRun(pool, { ...owner, prompt: '继续修改', baseBuildId: first.buildId });
    assert.equal(run.baseVersionId, again.id);
    assert.deepEqual((await readRunContext(pool, run.id)).history, ['原版']);
    const redeployed = await publishVersion(pool, projectId, token, again.id);
    assert.equal(redeployed.publicationKey, publicationKey);
    assert.equal(await resolvePublication(pool, publicationKey), digest('html-原版'));
  },
);

test(
  'only local approved versions can be edited, restored or published, and revocation survives republishing',
  opts,
  async (t) => {
    const { pool, owner, projectId, token, read, save, begin, review } = await setup(t);
    const first = await save('第一版');
    const head = await save('第二版');
    const other = await createProject(pool, '另一项目');
    const failed = await begin('修改未通过', first);
    const build = await review(failed.id, '故障', false);
    assert.equal(await completeReview(pool, failed.id, build.id, '检查失败'), null);
    const state = await read();
    assert.equal(state.currentVersionId, head.id);
    assert.equal(state.workingBuildId, head.buildId);
    assert.equal(state.builds.at(-1)?.id, build.id);
    // Even a legacy version row without an approved review must stay hidden.
    const invalid = await pool.query(
      'INSERT INTO versions(project_id, number, build_id, snapshot_id) VALUES($1, 3, $2, $3) RETURNING id',
      [projectId, build.id, build.snapshotId],
    );
    for (const id of [invalid.rows[0].id, build.id, randomUUID(), 'not-a-uuid']) {
      await assert.rejects(publishVersion(pool, projectId, token, id), withCode(404));
      await assert.rejects(restoreVersion(pool, projectId, token, id, head.id), withCode(404));
      await assert.rejects(
        startRun(pool, { ...owner, prompt: '无效版本', fromVersionId: id, baseBuildId: build.id }),
        withCode(404),
      );
    }
    for (const { projectId: id, token: key } of [other, { projectId, token: other.token }]) {
      await assert.rejects(publishVersion(pool, id, key, first.id), withCode(404));
      await assert.rejects(restoreVersion(pool, id, key, first.id, head.id), withCode(404));
      await assert.rejects(
        startRun(pool, {
          projectId: id,
          token: key,
          prompt: '跨项目',
          fromVersionId: first.id,
          baseBuildId: first.buildId,
        }),
        withCode(404),
      );
    }
    for (const baseBuildId of [undefined, null, head.buildId]) {
      await assert.rejects(
        startRun(pool, { ...owner, prompt: '错配', fromVersionId: first.id, baseBuildId }),
        withCode(409),
      );
    }
    assert.deepEqual(await read(), state);
    const live = await publishVersion(pool, projectId, token, first.id);
    assert.match(live.publicationKey, /^[A-Za-z0-9_-]{32}$/);
    await assert.rejects(unpublishVersion(pool, projectId, other.token), withCode(404));
    assert.equal(await resolvePublication(pool, live.publicationKey), digest('html-第一版'));
    assert.deepEqual(await unpublishVersion(pool, projectId, token), {
      publishedVersionId: null,
      publicationKey: null,
    });
    assert.deepEqual(await read(), state);
    const newLive = await publishVersion(pool, projectId, token, head.id);
    assert.notEqual(newLive.publicationKey, live.publicationKey);
    for (const key of [live.publicationKey, token, projectId, 'x'.repeat(32), '']) {
      assert.equal(await resolvePublication(pool, key), null);
    }
  },
);

test(
  'a pending design cannot be answered as a clarification, and private metadata stays server-side',
  opts,
  async (t) => {
    const { pool, owner, projectId, token, save, read } = await setup(t);
    const version = await save('订单');
    const metadata = {
      design: { batch: randomUUID(), round: 1, status: 'waiting', options: [] },
      selection: { label: '燕麦拿铁', scope: 'one' },
      images: [{ title: '咖啡', source: 'qwen', digest: digest('photo') }],
      location: { file: 'private-component.tsx', line: 21 },
      requests: { job: { requestId: 'private-provider-reference' } },
    };
    const run = await startRun(pool, { ...owner, prompt: '换插图', metadata });
    assert.deepEqual((await readRunContext(pool, run.id)).metadata, metadata);
    await assert.rejects(restoreVersion(pool, projectId, token, version.id, version.id), withCode(409));
    await pauseRun(pool, run.id, '选择方向', []);
    const state = await read();
    const waiting = state.runs.at(-1)!;
    assert.deepEqual(waiting.design, metadata.design);
    assert.ok(!('question' in state.messages.at(-1)!));
    assert.deepEqual(waiting.selection, metadata.selection);
    assert.deepEqual(waiting.images, metadata.images);
    const events = await listEvents(pool, projectId, token);
    assert.doesNotMatch(JSON.stringify([run, state, events]), /private-|metadata|requests|location/);
    await assert.rejects(answerRun(pool, projectId, token, run.id, '绕过选稿'), withCode(409));
    await assert.rejects(restoreVersion(pool, projectId, token, version.id, version.id), withCode(409));
    await cancelRun(pool, projectId, token, run.id);
    assert.equal((await restoreVersion(pool, projectId, token, version.id, version.id)).number, 2);
  },
);

test('a changed expected head rejects an otherwise complete review atomically', opts, async (t) => {
  const { pool, projectId, begin, read, review, save } = await setup(t);
  const old = await save('V1');
  const head = await save('V2');
  const run = await begin('基于旧稿新建', old);
  const candidate = await review(run.id, '新稿');
  assert.deepEqual((await readRunContext(pool, run.id)).checks, [check]);
  // Simulate a stale worker after another writer moved the head.
  await pool.query('UPDATE projects SET current_version_id=$2 WHERE id=$1', [projectId, old.id]);
  await assert.rejects(completeReview(pool, run.id, candidate.id, '迟到'), withCode(409));
  const state = await read();
  assert.deepEqual(state.versions, [old, head]);
  assert.equal(state.currentVersionId, old.id);
  assert.equal(state.workingBuildId, head.buildId);
  assert.equal(state.runs.at(-1)?.status, 'running');
});

test('publishing can race an edit, while a restore and a stale edit cannot both win', opts, async (t) => {
  const { pool, owner, projectId, token, connect, read, save } = await setup(t);
  const other = await connect();
  const source = await save('原版');
  const head = await save('新版');
  const edit = () => startRun(pool, { ...owner, prompt: '接着改', baseBuildId: head.buildId });
  const [publication, first] = await Promise.all([
    publishVersion(other, projectId, token, source.id),
    edit(),
  ]);
  assert.equal(await resolvePublication(pool, publication.publicationKey), digest('html-原版'));
  assert.equal(first.baseVersionId, head.id);
  await cancelRun(pool, projectId, token, first.id);
  const [, second] = await Promise.all([unpublishVersion(other, projectId, token), edit()]);
  assert.equal(await resolvePublication(pool, publication.publicationKey), null);
  assert.equal(second.baseVersionId, head.id);
  await cancelRun(pool, projectId, token, second.id);
  const race = await Promise.allSettled([
    restoreVersion(other, projectId, token, source.id, head.id),
    edit(),
  ]);
  assert.equal(race.filter((r) => r.status === 'fulfilled').length, 1);
  assert(race.some((r) => r.status === 'rejected' && withCode(409)(r.reason)));
  const state = await read();
  if (race[0].status === 'fulfilled') {
    assert.equal(state.currentVersionId, race[0].value.id);
    assert.equal(state.workingBuildId, source.buildId);
    assert.equal(state.runs.at(-1)?.status, 'cancelled');
  } else {
    assert.equal(state.currentVersionId, head.id);
    assert.equal(state.workingBuildId, head.buildId);
    assert.equal(state.runs.at(-1)?.status, 'running');
  }
});
