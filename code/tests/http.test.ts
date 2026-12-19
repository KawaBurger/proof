import assert from 'node:assert/strict';
import { chmod, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { artifacts, previewTickets } from '../server/artifacts.js';
import { loadConfig } from '../server/config.js';
import { fixture, readStream, studio, temp } from './studio.js';

const connectionString = process.env.DATABASE_URL;
const integration = Boolean(connectionString && process.env.PROOF_TEST_DOCKER === '1');

test('artifacts are content-addressed, read-only and verified before serving', async (t) => {
  const dir = await temp(t);
  const store = artifacts(dir);
  const result = fixture('test app');
  await Promise.all([store.save(result), store.save(result)]);
  const file = join(dir, result.digest + '.html');
  assert.deepEqual(await readdir(dir), [result.digest + '.html']);
  assert.equal((await stat(file)).mode & 0o222, 0);
  assert.equal(await store.read(result.digest), result.html);
  await assert.rejects(store.read('../outside'));
  await assert.rejects(store.save({ ...result, html: 'wrong content' }));
  await chmod(file, 0o600);
  await writeFile(file, 'changed');
  await assert.rejects(store.read(result.digest));
  await assert.rejects(store.save(result));
});

test('preview access is temporary and limited to an issued ticket', () => {
  const tickets = previewTickets();
  const token = tickets.issue('a');
  assert.equal(tickets.resolve(token), 'a');
  assert.equal(tickets.resolve('a'), undefined);
  const expired = previewTickets(0);
  assert.equal(expired.resolve(expired.issue('a')), undefined);
  assert.throws(() => loadConfig({ PROOF_PORT: '4618' }));
});

test(
  'API rejects cross-project access, concurrent tasks and late completions',
  { skip: !connectionString },
  async (t) => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const s = await studio(t, async () => {
      entered.resolve();
      await gate.promise;
      return fixture('cancelled');
    });
    t.after(() => gate.resolve());
    const { owner, base, request } = s;
    const other = await s.make();
    assert.equal((await request('/projects')).status, 404);
    assert.equal((await request(base, other.token)).status, 404);
    assert.equal((await request(base + '/events', other.token)).status, 404);
    assert.equal((await request(base + '/runs', owner.token, { template: 'coffee', files: {} })).status, 400);
    assert.equal(
      (await fetch(s.url + '/api/health', { headers: { Origin: 'https://invalid.example' } })).status,
      403,
    );
    const run = await request(base + '/runs', owner.token, { template: 'coffee' });
    assert.equal(run.status, 202);
    const { id } = await run.json();
    await entered.promise;
    try {
      assert.equal(
        (await request('/projects/' + other.projectId + '/runs', other.token, { template: 'coffee' })).status,
        409,
      );
      const cancel = base + '/runs/' + id + '/cancel';
      assert.equal((await request(cancel, other.token, {})).status, 404);
      assert.equal((await request(cancel, owner.token, {})).status, 200);
    } finally {
      gate.resolve();
    }
    await s.restart();
    const state = await s.get();
    assert.equal(state.runs[0].status, 'cancelled');
    assert.equal(state.builds.length, 0);
    assert.equal(JSON.stringify(state).includes(owner.token), false);
  },
);

test(
  'HTTP → PostgreSQL → offline Docker → separate preview survives API restart',
  { skip: !integration },
  async (t) => {
    const s = await studio(t);
    const { base, owner, request } = s;
    const health = await (await request('/health')).json();
    assert.deepEqual(health, {
      ready: true,
      database: true,
      builder: true,
      modelConfigured: false,
      mode: 'fixture',
    });
    const res = await request(base + '/runs', owner.token, { template: 'coffee' });
    assert.equal(res.status, 202);
    let state = await s.get();
    for (let i = 0; i < 150 && state.runs[0].status === 'running'; i++) {
      await delay(150);
      state = await s.get();
    }
    assert.equal(state.runs[0].status, 'succeeded', state.runs[0].error);
    const { id, digest } = state.builds[0];
    const path = base + '/builds/' + id + '/preview';
    const ticket = async () => (await (await request(path, owner.token, {})).json()).url as string;
    assert.equal((await request(path, (await s.make()).token, {})).status, 404);
    const previewUrl = await ticket();
    assert.notEqual(new URL(previewUrl).origin, s.url);
    assert(!previewUrl.includes(owner.token));
    const preview = await fetch(previewUrl);
    assert.equal(preview.status, 200);
    assert.match(
      preview.headers.get('content-security-policy')!,
      /sandbox allow-scripts;.*connect-src 'none'/,
    );
    const html = await preview.text();
    assert.equal(fixture(html).digest, digest);
    assert(html.includes('Oat Latte'));
    assert.equal((await fetch(new URL('/api/health', previewUrl))).status, 404);
    await s.restart();
    assert.deepEqual(await s.get(), state);
    const after = await (await request(base + '/events?after=1', owner.token)).json();
    assert.deepEqual(
      after.map((event: { seq: number }) => event.seq),
      [2, 3, 4],
    );
    assert.equal(after.at(-1).data.digest, digest);
    assert.equal(await (await fetch(await ticket())).text(), html);
  },
);

test(
  'generation requires a configured provider and refuses credentials before storing requests',
  { skip: !connectionString },
  async (t) => {
    const s = await studio(t);
    const { base, owner, request } = s;
    const start = (body: object) => request(base + '/runs', owner.token, body);
    const noKey = await start({ prompt: '做个番茄钟', baseBuildId: null });
    assert.equal(noKey.status, 503);
    assert.match((await noKey.json()).error, /DeepSeek.*密钥/);
    const fakeKey = 'sk-' + 'x'.repeat(32);
    const badName = await request('/projects', undefined, { name: fakeKey });
    assert.equal(badName.status, 400);
    assert(!(await badName.text()).includes(fakeKey));
    for (const body of [
      { prompt: '请帮我保存 ' + fakeKey, baseBuildId: null },
      { prompt: 'x'.repeat(8001), baseBuildId: null },
      { prompt: '没有版本基准' },
      { prompt: '不要接受自带的代码', baseBuildId: null, files: {} },
    ]) {
      const res = await start(body);
      assert.equal(res.status, 400);
      assert(!(await res.text()).includes(fakeKey));
    }
    assert.equal((await s.get()).lastSeq, 0);
  },
);

test(
  'SSE authenticates before opening, resumes at the last seen ID and ends on cancellation',
  { skip: !connectionString },
  async (t) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const s = await studio(t, undefined, async ({ signal, progress }) => {
      await progress('正在制作日历。');
      entered.resolve(signal);
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
      // Simulate a delayed tool result even after the abort was delivered.
      return {
        files: { 'src/App.tsx': 'export default () => null' },
        output: fixture('late'),
        summary: '迟到的结果',
      };
    });
    const { base, owner, request } = s;
    const forbidden = await s.stream({ token: (await s.make()).token });
    assert.equal(forbidden.status, 404);
    assert.match(forbidden.headers.get('content-type')!, /^application\/json/);
    assert.equal((await s.stream({ after: -1 })).status, 400);
    assert.equal((await s.stream({ after: 2 ** 31 })).status, 400);
    const task = await request(base + '/runs', owner.token, { prompt: '日历', baseBuildId: null });
    assert.equal(task.status, 202);
    const { id } = await task.json();
    const signal = await Promise.race([entered.promise, delay(3000, null, { ref: false })]);
    assert.ok(signal);
    const initial = await s.stream({ after: 0 });
    assert.equal(initial.status, 200);
    const reader = initial.body!.getReader();
    const decoder = new TextDecoder();
    let first = '';
    while (!first.includes('id: 1\ndata: ') || !first.includes('run.started')) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      first += decoder.decode(value, { stream: true });
    }
    assert(!first.includes(owner.token));
    await reader.cancel();
    const resumed = await s.stream({ lastId: 1 });
    const cancel = await request(base + '/runs/' + id + '/cancel', owner.token, {});
    assert.equal(cancel.status, 200);
    const events = await readStream(resumed, owner.token);
    assert.deepEqual(
      events.map((e) => e.seq),
      [2, 3, 4],
    );
    assert.deepEqual(
      events.map((e) => e.type),
      ['run.progress', 'run.progress', 'run.cancelled'],
    );
    assert.ok(events.every((e) => e.runId === id));
    assert.equal(signal.aborted, true);
    const replay = await readStream(await s.stream({ after: 3, lastId: 1 }), owner.token);
    assert.deepEqual(replay, events.slice(-1));
    assert.deepEqual(await readStream(await s.stream({ after: 4 }), owner.token), []);
    await s.restart();
    const state = await s.get();
    assert.deepEqual(state.builds, []);
    assert.equal(state.lastSeq, 4);
    assert(!JSON.stringify(state).includes('迟到的结果'));
  },
);

test(
  'generation resumes from immutable sources, rejects stale edits and preserves both previews on failure',
  { skip: !connectionString },
  async (t) => {
    const seen: { prompt: string; history: string[]; initial: Record<string, string> }[] = [];
    const first = '做个读书清单';
    const edit = '把书名改为白夜';
    const failure = '故意触发失败';
    const privateDiagnostic = 'UNSAFE_PROVIDER_DIAGNOSTIC';
    const original = {
      'src/App.tsx': 'export default () => <main>雪国</main>',
      'src/style.css': 'main{color:navy}',
    };
    const revised = { ...original, 'src/App.tsx': original['src/App.tsx'].replace('雪国', '白夜') };
    const s = await studio(
      t,
      async ({ files }) =>
        fixture(files['src/App.tsx'].includes('白夜') ? '<main>白夜</main>' : '<main>雪国</main>'),
      async ({ prompt, history, initial, usage, progress, compile, signal }) => {
        seen.push({ prompt, history, initial: { ...initial } });
        await progress('正在设置书名。');
        await usage({ input: 40, output: 12, cacheRead: 3, cacheWrite: 0, costUsd: 0.000023 });
        if (prompt === failure) {
          initial['src/App.tsx'] = 'failed edit';
          throw new Error(privateDiagnostic);
        }
        const files =
          prompt === first
            ? original
            : { ...initial, 'src/App.tsx': initial['src/App.tsx'].replace('雪国', '白夜') };
        return { files, output: await compile({ files, signal }), summary: '已更新书单。' };
      },
    );
    const { owner, base, request } = s;
    const start = (prompt: string, baseBuildId: string | null) =>
      request(base + '/runs', owner.token, { prompt, baseBuildId });
    const generate = async (prompt: string, baseBuildId: string | null) => {
      const { lastSeq } = await s.get();
      const response = await start(prompt, baseBuildId);
      assert.equal(response.status, 202);
      const run = await response.json();
      assert.equal(run.baseBuildId, baseBuildId);
      const events = await readStream(await s.stream({ after: lastSeq }), owner.token);
      assert.equal(events[0]!.type, 'run.started');
      assert.equal(events[0]!.data.prompt, prompt);
      assert.ok(events.every((e, i) => e.seq === lastSeq + i + 1 && e.runId === run.id));
      assert.equal(events.at(-1)!.type, prompt === failure ? 'run.failed' : 'run.succeeded');
      const state = await s.get();
      assert.equal(state.lastSeq, events.at(-1)!.seq);
      assert.equal(state.runs.at(-1).usage.calls, 1);
      assert.equal(state.runs.at(-1).usage.costUsd, 0.000023);
      const publicData = JSON.stringify({ state, events, run });
      assert(!publicData.includes(owner.token));
      assert(!publicData.includes(privateDiagnostic));
      assert(!publicData.includes('src/App.tsx'));
      return state;
    };
    const preview = async (buildId: string) => {
      const res = await request(base + '/builds/' + buildId + '/preview', owner.token, {});
      assert.equal(res.status, 200);
      const { url } = await res.json();
      assert(!url.includes(owner.token));
      return (await fetch(url)).text();
    };
    const v1 = await generate(first, null);
    const a = v1.builds[0];
    assert.ok(a.snapshotId);
    assert.equal(v1.messages.at(-1).content, '已更新书单。');
    await s.restart();
    assert.deepEqual(await s.get(), v1);
    const v2 = await generate(edit, a.id);
    const b = v2.builds[1];
    assert.ok(b.snapshotId);
    assert.notEqual(a.snapshotId, b.snapshotId);
    assert.notEqual(a.digest, b.digest);
    assert.equal((await start('过期需求', a.id)).status, 409);
    assert.deepEqual(await s.get(), v2);
    const failed = await generate(failure, b.id);
    assert.deepEqual(failed.builds, [a, b]);
    assert.equal(failed.runs.at(-1).status, 'failed');
    await s.restart();
    assert.equal(await preview(a.id), '<main>雪国</main>');
    assert.equal(await preview(b.id), '<main>白夜</main>');
    assert.deepEqual(seen, [
      { prompt: first, history: [], initial: {} },
      { prompt: edit, history: [first], initial: original },
      { prompt: failure, history: [first, edit], initial: revised },
    ]);
  },
);

test(
  'SSE closes when the terminal event is exactly at the end of a full replay page',
  { skip: !connectionString },
  async (t) => {
    const s = await studio(t, undefined, async ({ progress }) => {
      // The worker contributes four events: start, prepare, save and finish.
      for (let i = 1; i <= 196; i++) await progress('已处理第 ' + i + ' 项。');
      return {
        files: { 'src/App.tsx': 'export default () => null' },
        output: fixture('replay'),
        summary: '已完成。',
      };
    });
    const res = await s.request(s.base + '/runs', s.owner.token, { prompt: '进度演示', baseBuildId: null });
    assert.equal(res.status, 202);
    const live = await readStream(await s.stream(), s.owner.token);
    assert.equal(live.length, 200);
    assert.equal(live.at(-1)!.type, 'run.succeeded');
    const replay = await readStream(await s.stream({ after: 0 }), s.owner.token);
    assert.deepEqual(replay, live);
  },
);
