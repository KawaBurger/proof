import assert from 'node:assert/strict';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { freeze } from '../server/acceptance/checks.js';
import type { Acceptance } from '../server/acceptance/review.js';
import type { Generator } from '../server/agent/generate.js';
import type { readProject } from '../server/db/index.js';
import type { Session } from '../server/verifier/index.js';
import { fixture, readStream, studio } from './studio.js';

const opts = { skip: !process.env.DATABASE_URL };
const checks = freeze([{ action: '查看应付金额', target: '应付', comparison: 'amount', expected: '26' }]);
const ask = { text: '想调整哪一款？', choices: ['燕麦拿铁', '抹茶拿铁'] };
// These buffers exercise the file store and HTTP transport only. Docker
// verifier tests exercise real screenshots and decodable recordings.
const png = (value: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from([value])]);
const webm = (value: number) => Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from([value])]);

function session(value: number): Session {
  const observation = { text: '应付 ¥' + value, controls: [] };
  return {
    observe: async () => observation,
    act: async () => ({ observation, atMs: 100, screenshot: png(value) }),
    finish: async () => ({ video: webm(value), durationMs: 800 }),
    close: async () => {},
  };
}

async function setup(t: TestContext, overrides: Partial<Acceptance> = {}, prices = [26]) {
  const calls: Parameters<Generator>[0][] = [];
  const s = await studio(
    t,
    async ({ files }) => fixture(files['src/App.tsx']),
    async (req) => {
      const amount = prices[calls.length];
      calls.push(req);
      const files = { 'src/App.tsx': 'export default () => <main>应付 ' + amount + '</main>' };
      return { files, output: await req.compile({ files, signal: req.signal }), summary: '已更新应付金额。' };
    },
    {
      ready: async () => true,
      plan: async () => ({ kind: 'checks', checks }),
      decide: async () => ({ action: { kind: 'observe' }, more: false }),
      open: async (html) => session(Number(html.match(/应付 (\d+)/)?.[1])),
      ...overrides,
    },
  );
  const { owner, base, request } = s;
  const get = async (): ReturnType<typeof readProject> => s.get();
  const run = async (prompt = '制作订单页') => {
    const res = await request(base + '/runs', owner.token, { prompt, baseBuildId: null });
    assert.equal(res.status, 202);
    return (await res.json()).id as string;
  };
  const events = async (after = 0) => readStream(await s.stream({ after }), owner.token);
  return { ...s, get, run, events, calls };
}

test(
  'a pending question survives restart and one authorized answer resumes the same run once',
  opts,
  async (t) => {
    const answers: (string | undefined)[] = [];
    const s = await setup(t, {
      plan: async ({ answer }) => {
        answers.push(answer);
        return answer ? { kind: 'checks', checks } : { kind: 'question', ...ask };
      },
    });
    const { request, base, owner, calls } = s;
    const other = await s.make();
    const id = await s.run('把拿铁改成26元');
    const waiting = await s.events();
    assert.equal(waiting.at(-1)?.type, 'run.waiting');
    assert.deepEqual(waiting.at(-1)?.data.question, ask);
    const pending = await s.get();
    assert.equal(pending.runs[0].status, 'waiting');
    assert.deepEqual(pending.runs[0].question, ask);
    const message = pending.messages.at(-1)!;
    assert.equal(message.role, 'assistant');
    assert.equal(message.content, ask.text);
    assert.deepEqual(message.question, ask);
    assert.deepEqual(pending.builds, []);
    assert.equal(calls.length, 0);
    await s.restart();
    assert.deepEqual(await s.get(), pending);
    assert.deepEqual(await s.events(pending.lastSeq), []);
    const otherBase = '/projects/' + other.projectId;
    assert.equal(
      (await request(otherBase + '/runs', other.token, { prompt: '另一个项目', baseBuildId: null })).status,
      409,
    );
    const suffix = '/runs/' + id + '/answer';
    const body = { answer: ask.choices[0] };
    assert.equal((await request(base + suffix, undefined, body)).status, 404);
    assert.equal((await request(base + suffix, other.token, body)).status, 404);
    assert.equal((await request(otherBase + suffix, other.token, body)).status, 404);
    for (const invalid of [{ answer: '   ' }, { ...body, checks }, { answer: 'sk-' + 'x'.repeat(30) }]) {
      assert.equal((await request(base + suffix, owner.token, invalid)).status, 400);
    }
    assert.deepEqual(await s.get(), pending);
    const answer = () => request(base + suffix, owner.token, body);
    const responses = await Promise.all([answer(), answer()]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [202, 409]);
    const resumed = await s.events(pending.lastSeq);
    assert.equal(resumed[0].type, 'run.answered');
    assert.equal(resumed.at(-1)?.type, 'run.succeeded');
    assert.ok(resumed.every((e, i) => e.runId === id && e.seq === pending.lastSeq + i + 1));
    const state = await s.get();
    assert.deepEqual(answers, [undefined, body.answer]);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].prompt.includes(body.answer));
    assert.deepEqual(calls[0].checks, checks);
    assert.equal(state.runs.length, 1);
    assert.equal(state.runs[0].question, null);
    assert.deepEqual(
      state.messages.filter((m) => m.question),
      [message],
    );
    assert.equal(state.messages[pending.messages.length].content, body.answer);
    assert.deepEqual(
      state.messages.filter((m) => m.role === 'user').map((m) => m.content),
      ['把拿铁改成26元', body.answer],
    );
    assert.equal(state.builds[0].version, 1);
    assert.equal((await answer()).status, 409);
    await s.restart();
    assert.deepEqual(await s.get(), state);
  },
);

test(
  'free-form clarification keeps an empty choice list and the submitted answer in history',
  opts,
  async (t) => {
    const question = { text: '请填写商品名称和新价格。', choices: [] };
    const s = await setup(t, {
      plan: async ({ answer }) => (answer ? { kind: 'checks', checks } : { kind: 'question', ...question }),
    });
    const id = await s.run('把拿铁改价');
    await s.events();
    const pending = await s.get();
    assert.deepEqual(pending.messages.at(-1)?.question, question);
    const answer = '改成燕麦拿铁每杯 26 元';
    assert.equal(
      (await s.request(s.base + '/runs/' + id + '/answer', s.owner.token, { answer })).status,
      202,
    );
    await s.events(pending.lastSeq);
    const state = await s.get();
    assert.equal(state.runs[0].question, null);
    assert.deepEqual(
      state.messages.filter((m) => m.question),
      [pending.messages.at(-1)],
    );
    const reply = state.messages[pending.messages.length];
    assert.equal(reply.role, 'user');
    assert.equal(reply.runId, id);
    assert.equal(reply.content, answer);
    assert.ok(!('question' in reply));
  },
);

test(
  'a direct answer produces no build, and cancelling a question releases the project lock',
  opts,
  async (t) => {
    const text = '当前只支持制作前端应用。';
    const s = await setup(t, {
      plan: async ({ prompt }) =>
        prompt.includes('能否') ? { kind: 'answer', text } : { kind: 'question', ...ask },
    });
    await s.run('能否连接数据库？');
    assert.equal((await s.events()).at(-1)?.type, 'run.succeeded');
    const reply = await s.get();
    assert.equal(reply.messages.at(-1)?.content, text);
    assert.ok(reply.messages.every((m) => !('question' in m)));
    assert.deepEqual(reply.runs[0].checks, []);
    assert.deepEqual(reply.runs[0].attempts, []);
    assert.deepEqual(reply.builds, []);
    const id = await s.run('修改拿铁价格');
    assert.equal((await s.events(reply.lastSeq)).at(-1)?.type, 'run.waiting');
    const path = s.base + '/runs/' + id;
    assert.equal((await s.request(path + '/cancel', s.owner.token, {})).status, 200);
    assert.equal((await s.request(path + '/answer', s.owner.token, { answer: '迟到的答复' })).status, 409);
    const state = await s.get();
    assert.equal(state.runs.at(-1)?.status, 'cancelled');
    assert.deepEqual(
      state.messages.filter((m) => m.question).map((m) => m.question),
      [ask],
    );
    await s.run('能否做后端？');
    assert.equal((await s.events(state.lastSeq)).at(-1)?.type, 'run.succeeded');
    assert.equal(s.calls.length, 0);
  },
);

test(
  'repair preserves both attempts, but only the owner can replay their intact project evidence',
  opts,
  async (t) => {
    const s = await setup(t, {}, [21, 26]);
    await s.run();
    const events = await s.events();
    assert.equal(events.at(-1)?.type, 'run.succeeded');
    assert.equal(events.filter((e) => e.type === 'run.checks').length, 1);
    const state = await s.get();
    const [first, last] = state.runs[0].attempts;
    assert.deepEqual(
      state.runs[0].attempts.map((a) => a.status),
      ['failed', 'passed'],
    );
    assert.equal(s.calls.length, 2);
    assert.deepEqual(s.calls[1].failures, first.steps);
    assert.deepEqual(s.calls[1].checks, checks);
    assert.match(s.calls[1].initial['src/App.tsx'], /应付 21/);
    assert.equal(state.builds.length, 1);
    assert.equal(state.builds[0].id, last.buildId);
    assert.equal(state.builds[0].version, 1);
    await s.restart();
    assert.deepEqual(await s.get(), state);
    const { request, base, owner } = s;
    assert.equal(
      (await request(base + '/builds/' + first.buildId + '/preview', owner.token, {})).status,
      404,
    );
    const other = await s.make();
    for (const [a, amount] of [
      [first, 21],
      [last, 26],
    ] as const) {
      for (const [digest, bytes, mime] of [
        [a.video, webm(amount), 'video/webm'],
        [a.steps[0].screenshot, png(amount), 'image/png'],
      ] as const) {
        const path = '/evidence/' + digest;
        assert.equal((await request(base + path)).status, 404);
        assert.equal((await request(base + path, other.token)).status, 404);
        assert.equal((await request('/projects/' + other.projectId + path, other.token)).status, 404);
        const res = await request(base + path, owner.token);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), mime);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
      }
    }
    await rm(join(s.root, 'evidence', last.video!));
    assert.equal((await request(base + '/evidence/' + last.video, owner.token)).status, 404);
    const corrupt = join(s.root, 'evidence', last.steps[0].screenshot!);
    await chmod(corrupt, 0o600);
    await writeFile(corrupt, png(99));
    await chmod(corrupt, 0o400);
    assert.equal((await request(base + '/evidence/' + last.steps[0].screenshot, owner.token)).status, 404);
  },
);

test(
  'missing recordings retry the same build once and preserve an unverified, playable draft',
  opts,
  async (t) => {
    const opened: string[] = [];
    const s = await setup(t, {
      open: async (html) => {
        opened.push(html);
        return {
          ...session(26),
          finish: async () => ({ video: Buffer.from('invalid WebM'), durationMs: 800 }),
        };
      },
    });
    await s.run();
    assert.equal((await s.events()).at(-1)?.type, 'run.succeeded');
    assert.equal(opened.length, 2);
    assert.equal(opened[0], opened[1]);
    assert.equal(s.calls.length, 1);
    const state = await s.get();
    assert.equal(state.runs[0].attempts.length, 1);
    const [attempt] = state.runs[0].attempts;
    assert.equal(attempt.status, 'unverified');
    assert.equal(attempt.video, null);
    assert.equal(state.builds[0].version, null);
    const preview = await s.request(s.base + '/builds/' + attempt.buildId + '/preview', s.owner.token, {});
    assert.equal(preview.status, 200);
    assert.equal(await (await fetch((await preview.json()).url)).text(), opened[0]);
  },
);

test(
  'a candidate is previewable during review, but cancelling prevents a late version commit',
  opts,
  async (t) => {
    const opened = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const s = await setup(t, {
      open: async () => {
        opened.resolve();
        await release.promise;
        return session(26);
      },
    });
    const id = await s.run();
    let candidate;
    try {
      assert.ok(await Promise.race([opened.promise.then(() => true), delay(5000, false, { ref: false })]));
      const current = await s.get();
      assert.equal(current.runs[0].status, 'running');
      candidate = current.builds[0];
      assert.equal(candidate.version, null);
      assert.equal(
        (await s.request(s.base + '/builds/' + candidate.id + '/preview', s.owner.token, {})).status,
        200,
      );
      assert.equal((await s.request(s.base + '/runs/' + id + '/cancel', s.owner.token, {})).status, 200);
    } finally {
      release.resolve();
    }
    await s.restart();
    const stopped = await s.get();
    assert.equal(stopped.runs[0].status, 'cancelled');
    assert.deepEqual(stopped.runs[0].attempts, []);
    assert.deepEqual(stopped.builds, []);
    assert.equal(
      (await s.request(s.base + '/builds/' + candidate.id + '/preview', s.owner.token, {})).status,
      404,
    );
  },
);

test(
  'two unsuccessful repair rounds keep all three recordings and create no official version',
  opts,
  async (t) => {
    const s = await setup(t, {}, [21, 22, 23]);
    await s.run();
    assert.equal((await s.events()).at(-1)?.type, 'run.succeeded');
    const state = await s.get();
    assert.equal(s.calls.length, 3);
    assert.equal(state.builds[0].version, null);
    assert.deepEqual(
      state.runs[0].attempts.map((a) => [a.status, a.steps[0].actual]),
      [
        ['failed', '21'],
        ['failed', '22'],
        ['failed', '23'],
      ],
    );
    assert.equal(new Set(state.runs[0].attempts.map((a) => a.video)).size, 3);
    for (const call of s.calls) assert.deepEqual(call.checks, checks);
  },
);

test(
  'repair restores an interrupted seven-action check on the original snapshot before considering any edits',
  opts,
  async (t) => {
    let mode: 'missing' | 'invalid' | 'recovered' = 'missing';
    let attempts = 0;
    let judgments = 0;
    let opens = 0;
    let actions = 0;
    const screen = { text: '应付 26', controls: [{ id: 'e1', name: '确认', role: 'button' }] };
    const s = await setup(t, {
      open: async () => {
        opens++;
        let frame = 0;
        return {
          ...session(26),
          observe: async () => screen,
          checkpoint: async () => ({ observation: screen, screenshot: png(frame) }),
          act: async () => {
            actions++;
            return { observation: screen, atMs: ++frame * 50, screenshot: png(frame) };
          },
        };
      },
      decide: async (_check, _page, previous) => {
        attempts++;
        if (mode === 'missing' || (mode === 'recovered' && attempts === 3))
          return { action: { kind: 'click', id: 'e9' }, more: true };
        return { action: { kind: 'click', id: 'e1' }, more: previous.length < 6 };
      },
      judgeFunction: async ({ check, actions: performed }) => {
        assert.equal(performed.length, 7);
        judgments++;
        return {
          checkId: mode === 'invalid' || judgments === 1 ? 'wrong' : check.id,
          status: 'passed',
          actual: '26',
          reason: '七步操作后金额为 26。',
        };
      },
    });
    await s.run();
    await s.events();
    const first = await s.get();
    const interrupted = first.runs[0].attempts[0].steps[0];
    assert.equal(interrupted.issue, 'target');
    assert.equal(interrupted.retries, 2);
    assert.equal(judgments, 0);
    assert.equal(first.versions.length, 0);
    const repair = async (project: typeof first) => {
      attempts = judgments = actions = 0;
      const res = await s.request(s.base + '/runs', s.owner.token, {
        action: 'repair',
        baseBuildId: project.workingBuildId,
      });
      assert.equal(res.status, 202);
      await s.events(project.lastSeq);
      return s.get();
    };
    mode = 'invalid';
    const second = await repair(first);
    const invalid = second.runs[1].attempts[0].steps[0];
    assert.equal(invalid.issue, 'judgment_invalid');
    assert.equal(invalid.retries, 1);
    assert.equal(invalid.status, 'unverified');
    assert.equal(judgments, 2);
    assert.equal(actions, 7);
    assert.equal(second.versions.length, 0);
    assert.match(second.messages.at(-1)!.content, /未修改原稿/);
    mode = 'recovered';
    const last = await repair(second);
    const fixed = last.runs[2].attempts[0];
    assert.equal(fixed.status, 'passed');
    assert.equal(fixed.steps[0].issue, undefined);
    assert.equal(fixed.steps[0].retries, 2);
    assert.equal(actions, 7);
    assert.equal(attempts, 8);
    assert.equal(judgments, 2);
    assert.equal(opens, 3);
    assert.equal(s.calls.length, 1);
    assert.equal(last.versions.length, 1);
    assert.equal(last.builds.at(-1)!.snapshotId, first.builds[0].snapshotId);
    assert.equal(fixed.digest, first.builds[0].digest);
    await s.restart();
    assert.deepEqual(await s.get(), last);
  },
);
