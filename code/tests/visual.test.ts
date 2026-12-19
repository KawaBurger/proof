import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { evidenceStore } from '../server/acceptance/evidence.js';
import { evaluateVisual, validVisual, visualMode, type VisualJudge } from '../server/acceptance/visual.js';
import { acceptance, review, type Acceptance } from '../server/acceptance/review.js';
import type { Attempt, VisualIssue } from '../server/acceptance/types.js';
import type { Session, VisualCapture } from '../server/verifier/index.js';
import type { Generator } from '../server/agent/generate.js';
import type { readProject } from '../server/db/index.js';
import { fixture, studio, temp } from './studio.js';

const newPng = (background: string) =>
  sharp({ create: { width: 40, height: 35, channels: 3, background } })
    .png()
    .toBuffer();
const png = await Promise.all(['teal', 'orange', 'white', 'pink'].map(newPng));
const images = await Promise.all(png.map((bytes) => sharp(bytes).webp().toBuffer()));
const frames = (): VisualCapture[] => [
  { view: 'desktop', screenshot: png[0], issues: [] },
  { view: 'mobile', screenshot: png[1], issues: [] },
];
const box = { x: 50, y: 610, w: 800, h: 130 };
const block: VisualIssue = {
  kind: 'blocked_control',
  severity: 'blocking',
  view: 'mobile',
  box,
  detail: '底栏挡住提交按钮。',
};
const style: VisualIssue = { ...block, kind: 'design', detail: '标题可以稍微紧凑一些。' };
const ctx = { signal: new AbortController().signal, usage: async () => {} };
const check = {
  id: 'c1',
  action: '查看应付金额',
  target: '应付',
  comparison: 'amount' as const,
  expected: '26',
};
const visual = { mode: 'full' as const, prompt: '制作点单页。' };
const engine = (judge: VisualJudge, options: Partial<Session> = {}): Acceptance => ({
  ready: async () => true,
  open: async () => ({
    observe: async () => ({ text: '应付 26', controls: [] }),
    act: async () => ({ observation: { text: '应付 26', controls: [] }, atMs: 50, screenshot: png[2] }),
    finish: async () => ({ durationMs: 600, video: Buffer.from('1a45dfa301', 'hex') }),
    close: async () => {},
    visual: async () => frames(),
    ...options,
  }),
  plan: async () => ({ kind: 'checks', checks: [check] }),
  decide: async () => ({ action: { kind: 'observe' }, more: false }),
  captureVisual: true,
  judge,
});
const inspect = async (t: TestContext, reviewer: Acceptance) =>
  review({
    ...ctx,
    engine: reviewer,
    evidence: evidenceStore(await temp(t)),
    progress: async () => {},
    build: { id: 'b1', digest: 'a'.repeat(64) },
    checks: [check],
    html: 'test',
    sample: false,
    visual,
  });

test('impact classification compares the implemented patch as well as the request', () => {
  const src = { 'src/App.tsx': 'const price = 26;', 'src/style.css': 'main{gap:2px}' };
  const price = { ...src, 'src/App.tsx': 'const price = 28;' };
  assert.equal(visualMode('改到28元', {}, price), 'full');
  assert.equal(visualMode('改到28元', src, price), 'basic');
  assert.equal(visualMode('修改价格和字号', src, price), 'full');
  assert.equal(visualMode('改价为28元', src, { ...price, 'src/style.css': 'main{gap:20px}' }), 'full');
  assert.equal(visualMode('改到28元', src, { ...price, 'src/App.tsx': '<main>28</main>' }), 'full');
});

test('basic checks never call a model, subjective opinions cannot fail a build', async (t) => {
  const store = evidenceStore(await temp(t));
  const shots = frames();
  shots[1].issues.push({ kind: 'overflow', detail: '首屏存在横向滚动。', box });
  const result = await evaluateVisual(
    { ...visual, mode: 'basic' },
    shots,
    undefined,
    store,
    async () => assert.fail('paid'),
    ctx,
  );
  assert.equal(result.status, 'warning');
  assert.equal(result.frames.length, 2);
  assert.equal(result.issues[0].severity, 'advice');
  const reviewed = await inspect(
    t,
    engine(async (input) => {
      assert.deepEqual(
        input.frames.map((f) => f.view),
        ['desktop', 'mobile', 'interaction'],
      );
      assert.ok(input.frames.every((f) => f.bytes.toString('ascii', 8, 12) === 'WEBP'));
      return [style];
    }),
  );
  assert.equal(reviewed.status, 'passed');
  assert.equal(reviewed.visual?.status, 'warning');
  assert.ok(validVisual(reviewed));
});

test('a blocking visual finding can fail independently of passing functional steps and has bound evidence', async (t) => {
  const result = await inspect(
    t,
    engine(async () => [block]),
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.steps[0].status, 'passed');
  assert.equal(result.visual!.status, 'failed');
  assert.ok(validVisual(result));
  const invalid = (patch: Partial<NonNullable<Attempt['visual']>>) =>
    validVisual({ ...result, visual: { ...result.visual!, ...patch } });
  assert.equal(invalid({ status: 'passed' }), false);
  assert.equal(invalid({ issues: [{ ...block, box: { ...box, w: 999 } }] }), false);
  assert.equal(invalid({ frames: result.visual!.frames.slice(0, 1) }), false);
  assert.equal(
    invalid({
      frames: [...result.visual!.frames.slice(0, 2), { view: 'interaction', screenshot: 'e'.repeat(64) }],
    }),
    false,
  );
});

test('sensitive, absent or damaged evidence cannot cause model dispatch or a false visual approval', async (t) => {
  let calls = 0;
  for (const capture of [
    async () => [],
    async () => {
      throw new Error('camera failure');
    },
    async () => frames().map((f) => ({ ...f, sensitive: true })),
  ]) {
    const result = await inspect(
      t,
      engine(
        async () => {
          calls++;
          return [];
        },
        { visual: capture },
      ),
    );
    assert.equal(result.status, 'unverified');
    assert.equal(result.visual?.status, 'unverified');
    assert.ok(result.video);
    assert.ok(validVisual(result));
  }
  assert.equal(calls, 0);
  const hidden = await inspect(
    t,
    engine(
      async ({ frames: sent }) => {
        assert.deepEqual(
          sent.map((f) => f.view),
          ['desktop', 'mobile'],
        );
        return [];
      },
      {
        act: async () => ({
          observation: { text: '应付 26', controls: [] },
          atMs: 100,
          screenshot: png[3],
          sensitive: true,
        }),
      },
    ),
  );
  assert.equal(hidden.status, 'passed');
  assert.equal(hidden.visual?.frames.length, 2);
  const error = await inspect(
    t,
    engine(async () => {
      calls++;
      throw new Error('private upstream failure');
    }),
  );
  assert.equal(error.status, 'unverified');
  assert.doesNotMatch(JSON.stringify(error), /private upstream/);
  assert.equal(calls, 1);
});

test('no visual request is made for a bad recording and a media retry never double bills', async (t) => {
  let finishes = 0,
    requests = 0;
  const result = await inspect(
    t,
    engine(
      async () => {
        requests++;
        return [];
      },
      {
        finish: async () => ({
          durationMs: 600,
          video: ++finishes === 1 ? Buffer.from('bad') : Buffer.from('1a45dfa301', 'hex'),
        }),
      },
    ),
  );
  assert.equal(result.status, 'passed');
  assert.deepEqual([finishes, requests], [2, 1]);
});

const opts = { skip: !process.env.DATABASE_URL };
type Studio = Awaited<ReturnType<typeof studio>>;
async function submit(s: Studio, body: object) {
  const response = await s.request(s.base + '/runs', s.owner.token, body);
  assert.equal(response.status, 202);
  const { id } = await response.json();
  for (let i = 0; i < 250; i++) {
    const data: Awaited<ReturnType<typeof readProject>> = await s.get();
    const last = data.runs.at(-1)!;
    assert.equal(last.id, id);
    if (last.status !== 'running') {
      assert.equal(last.status, 'succeeded', last.error ?? 'unexpected terminal status');
      return data;
    }
    await delay(65);
  }
  return assert.fail('timed out waiting for review');
}

test(
  'visual-only failure invokes one scoped repair; fresh functional and visual evidence persists and stays private',
  opts,
  async (t) => {
    let judged = 0;
    const edits: Parameters<Generator>[0][] = [];
    const s = await studio(
      t,
      async ({ files }) => fixture(files['src/App.tsx']),
      async (req) => {
        edits.push(req);
        const files = { 'src/App.tsx': 'const total=26; // ' + edits.length };
        return { files, output: await req.compile({ files, signal: req.signal }), summary: '已调整页面。' };
      },
      engine(async () => (++judged === 1 ? [block] : [style])),
    );
    const state = await submit(s, { prompt: '制作点单页', baseBuildId: null });
    assert.equal(state.versions.length, 1);
    const [first, last] = state.runs[0].attempts;
    assert.equal(first.status, 'failed');
    assert.equal(last.status, 'passed');
    assert.equal(last.visual?.status, 'warning');
    assert.notEqual(first.buildId, last.buildId);
    assert.deepEqual(edits[1].visualFailures, [block]);
    assert.deepEqual(edits[1].failures, []);
    assert.equal(edits[1].mediaTools, undefined);
    assert.equal(judged, 2);
    await s.restart();
    assert.deepEqual(await s.get(), state);
    const other = await s.make();
    const path = '/evidence/' + first.visual!.frames[1].screenshot;
    assert.equal((await s.request('/projects/' + other.projectId + path, other.token)).status, 404);
    assert.equal((await s.request(s.base + path, other.token)).status, 404);
    const response = await s.request(s.base + path, s.owner.token);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png[1]);
  },
);

test(
  'redrawing a wrong image shares the initial three slots; no access or exhausted slots require a fresh opt-in',
  opts,
  async (t) => {
    for (const count of [0, 1, 3]) {
      let edits = 0,
        draws = 0,
        judged = 0;
      const s = await studio(
        t,
        async ({ files }) => fixture(files['src/App.tsx']),
        async (req) => {
          edits++;
          const draw = req.mediaTools?.find((tool) => tool.name === 'generate_image');
          if (edits > 1) assert.equal(count, 1);
          const number = edits === 1 ? count : 1;
          for (let i = 0; i < number; i++) {
            const result = await draw!.execute('art' + i, { title: '饮品' + i, description: '手绘茶杯' });
            assert.match(JSON.stringify(result.content), /proof-image:/);
          }
          const files = { 'src/App.tsx': 'const count=' + edits };
          return { files, output: await req.compile({ files, signal: req.signal }), summary: '已更新插图。' };
        },
        engine(async () => (++judged === 1 ? [{ ...block, kind: 'wrong_image' }] : [])),
        { draw: async () => ({ bytes: images[draws++] }) },
      );
      const state = await submit(s, { prompt: '需要一幅饮品插图', baseBuildId: null, assets: !!count });
      const first = state.runs[0].attempts[0];
      assert.ok(first);
      assert.equal(draws, count === 1 ? 2 : count);
      assert.equal(edits, count === 1 ? 2 : 1);
      assert.equal(state.versions.length, count === 1 ? 1 : 0);
      assert.equal(!!first.visual?.needsArtwork, count !== 1);
    }
  },
);

test(
  'a numeric follow-up uses basic checks, and the prior desktop reference only follows its own full review',
  opts,
  async (t) => {
    const seen: boolean[] = [];
    const s = await studio(
      t,
      async ({ files }) => fixture(files['src/App.tsx']),
      async (req) => {
        const files = { 'src/App.tsx': req.prompt.includes('价格') ? 'const price=27;' : 'const price=26;' };
        return { files, output: await req.compile({ files, signal: req.signal }), summary: '已更新。' };
      },
      engine(async ({ reference }) => {
        seen.push(!!reference);
        return [];
      }),
    );
    const one = await submit(s, { prompt: '做点单页', baseBuildId: null });
    const two = await submit(s, { prompt: '把价格改到27元', baseBuildId: one.workingBuildId });
    assert.equal(two.runs.at(-1)?.attempts[0].visual?.mode, 'basic');
    const three = await submit(s, {
      prompt: '改一下布局',
      fromVersionId: one.versions[0].id,
      baseBuildId: one.workingBuildId,
    });
    assert.equal(three.runs.at(-1)?.attempts[0].visual?.mode, 'full');
    assert.deepEqual(seen, [false, true]);
  },
);

test(
  'free fixed example runs the real browser at both widths without calling a model',
  { skip: !process.env.DATABASE_URL || process.env.PROOF_TEST_DOCKER !== '1' },
  async (t) => {
    const s = await studio(t, undefined, undefined, {
      ...acceptance(),
      judge: async () => assert.fail('sample cannot bill'),
    });
    const state = await submit(s, { template: 'coffee' });
    const report = state.runs[0].attempts[0];
    assert.equal(report.visual?.mode, 'basic');
    assert.equal(report.visual?.status, 'passed', JSON.stringify(report.visual?.issues));
    assert.deepEqual(
      report.visual?.frames.map((f) => f.view),
      ['desktop', 'mobile'],
    );
    assert.equal(report.status, 'passed');
    assert.equal(state.versions.length, 1);
  },
);

test('different obstructions on one screen remain distinct; overlapping measurements merge', async (t) => {
  const shots = frames();
  shots[1].issues.push({ kind: 'blocked_control', box, detail: '浏览器确认控件被遮挡。' });
  const result = await evaluateVisual(
    visual,
    shots,
    undefined,
    evidenceStore(await temp(t)),
    async () => [
      { ...block, kind: 'blocked_control', box: { ...box, x: 60 } },
      { ...block, kind: 'blocked_control', box: { ...box, y: 110 } },
    ],
    ctx,
  );
  assert.equal(result.issues.length, 2);
  assert.equal(result.issues[0].detail, '浏览器确认控件被遮挡。');
  assert.equal(result.issues[1].box?.y, 110);
});

test('losing a recording during model review prevents a pass without a second paid call', async (t) => {
  const storage = evidenceStore(await temp(t));
  let judged = 0;
  const result = await review({
    ...ctx,
    visual,
    engine: engine(async () => {
      judged++;
      return [];
    }),
    evidence: {
      ...storage,
      read: async (digest) => {
        const media = await storage.read(digest);
        if (judged && media.type === 'video/webm') throw new Error('removed');
        return media;
      },
    },
    progress: async () => {},
    build: { id: 'b1', digest: 'b'.repeat(64) },
    checks: [check],
    html: 'test',
    sample: false,
  });
  assert.equal(judged, 1);
  assert.equal(result.status, 'unverified');
  assert.equal(result.video, null);
});

test(
  'numeric edits to a failed draft never inherit approval from its earlier accepted parent',
  opts,
  async (t) => {
    let judged = 0;
    const s = await studio(
      t,
      async ({ files }) => fixture(files['src/App.tsx']),
      async (req) => {
        const files = { 'src/App.tsx': req.prompt.includes('价格') ? 'const price=28;' : 'const price=26;' };
        return { files, output: await req.compile({ files, signal: req.signal }), summary: '已更新。' };
      },
      engine(async () => {
        judged++;
        return judged === 1 ? [] : [{ ...block, kind: 'wrong_image' }];
      }),
    );
    const initial = await submit(s, { prompt: '制作点单页', baseBuildId: null });
    const draft = await submit(s, { prompt: '修改商品图', baseBuildId: initial.workingBuildId });
    assert.equal(draft.runs.at(-1)?.attempts[0].status, 'failed');
    const price = await submit(s, { prompt: '把价格改到28元', baseBuildId: draft.workingBuildId });
    assert.equal(price.runs.at(-1)?.attempts[0].visual?.mode, 'full');
    assert.equal(price.versions.length, 1);
    assert.equal(judged, 3);
  },
);

test(
  'recheck preserves the exact draft and contract, then repair rechecks before editing and never duplicates a saved version',
  opts,
  async (t) => {
    let mode: 'unknown' | 'blocked' | 'clear' = 'unknown';
    let plans = 0;
    let builds = 0;
    const edits: Parameters<Generator>[0][] = [];
    const reviewer = engine(async () => {
      if (mode === 'unknown') throw new Error('No visual result');
      return mode === 'blocked' ? [block] : [];
    });
    reviewer.plan = async () => {
      plans++;
      return { kind: 'checks', checks: [check] };
    };
    const s = await studio(
      t,
      async ({ files }) => {
        builds++;
        return fixture(files['src/App.tsx']);
      },
      async (req) => {
        edits.push(req);
        const files = { 'src/App.tsx': 'const order = ' + edits.length };
        if (edits.length === 2) mode = 'clear';
        return { files, output: await req.compile({ files, signal: req.signal }), summary: '制作。' };
      },
      reviewer,
    );
    const first = await submit(s, { prompt: '制作我的点单页', baseBuildId: null });
    const original = first.builds[0];
    assert.equal(first.runs[0].attempts[0].status, 'unverified');
    assert.equal(first.versions.length, 0);
    mode = 'blocked';
    const second = await submit(s, { action: 'recheck', baseBuildId: first.workingBuildId });
    const copy = second.builds.at(-1)!;
    assert.equal(second.runs[1].action, 'recheck');
    assert.equal(second.runs[1].attempts.length, 1);
    assert.equal(second.runs[1].attempts[0].status, 'failed');
    assert.deepEqual(second.runs[1].checks, first.runs[0].checks);
    assert.equal(copy.digest, original.digest);
    assert.equal(copy.snapshotId, original.snapshotId);
    assert.notEqual(copy.id, original.id);
    assert.equal(edits.length, 1);
    assert.equal(builds, 1);
    assert.equal(second.versions.length, 0);
    const post = (body: object) => s.request(s.base + '/runs', s.owner.token, body);
    assert.equal((await post({ action: 'repair', baseBuildId: first.workingBuildId })).status, 409);
    assert.equal(
      (await post({ action: 'repair', baseBuildId: second.workingBuildId, assets: true })).status,
      400,
    );
    const other = await s.make();
    assert.equal(
      (
        await s.request('/projects/' + other.projectId + '/runs', other.token, {
          action: 'recheck',
          baseBuildId: copy.id,
        })
      ).status,
      409,
    );
    const fixed = await submit(s, { action: 'repair', baseBuildId: second.workingBuildId });
    assert.equal(fixed.runs[2].action, 'repair');
    assert.deepEqual(
      fixed.runs[2].attempts.map((a) => a.status),
      ['failed', 'passed'],
    );
    assert.equal(fixed.runs[2].attempts[0].digest, original.digest);
    assert.equal(fixed.versions.length, 1);
    assert.equal(fixed.publishedVersionId, null);
    assert.equal(edits[1].prompt, '制作我的点单页');
    assert.deepEqual(edits[1].visualFailures, [block]);
    assert.deepEqual(edits[1].initial, { 'src/App.tsx': 'const order = 1' });
    assert.equal(edits[1].mediaTools, undefined);
    mode = 'blocked';
    const failed = await submit(s, { action: 'recheck', baseBuildId: fixed.workingBuildId });
    assert.equal(failed.runs[3].attempts[0].status, 'failed');
    assert.equal(failed.workingBuildId, fixed.workingBuildId);
    mode = 'clear';
    const fresh = await submit(s, { action: 'repair', baseBuildId: failed.workingBuildId });
    assert.deepEqual(
      fresh.runs[4].attempts.map((a) => a.status),
      ['passed'],
    );
    assert.equal(fresh.workingBuildId, fixed.workingBuildId);
    assert.deepEqual(fresh.versions, fixed.versions);
    assert.deepEqual(fresh.runs[0], first.runs[0]);
    assert.equal(plans, 1);
    assert.equal(edits.length, 2);
    assert.equal(builds, 2);
    await s.restart();
    assert.deepEqual(await s.get(), fresh);
  },
);

test(
  'rechecking an unverified draft can earn its first version without a generation or repair',
  opts,
  async (t) => {
    let reviews = 0,
      generated = 0;
    const s = await studio(
      t,
      async () => fixture('same'),
      async (req) => {
        generated++;
        const files = { 'src/App.tsx': 'const total=26;' };
        return { files, output: await req.compile({ files, signal: req.signal }), summary: '已制作。' };
      },
      engine(async () => {
        if (++reviews === 1) throw new Error('unknown');
        return [];
      }),
    );
    const before = await submit(s, { prompt: '点单页', baseBuildId: null });
    const after = await submit(s, { action: 'recheck', baseBuildId: before.workingBuildId });
    assert.equal(after.versions[0].number, 1);
    assert.equal(after.workingBuildId, after.versions[0].buildId);
    assert.equal(after.builds[0].snapshotId, after.builds[1].snapshotId);
    assert.equal(generated, 1);
    assert.equal(reviews, 2);
  },
);

for (const failure of ['visual', 'functional'])
  test(
    'repairs only the confirmed ' + failure + ' failure while the other verdict is unknown',
    opts,
    async (t) => {
      const edits: Parameters<Generator>[0][] = [];
      const reviewer = engine(
        async () => {
          if (edits.length > 1) return [];
          if (failure === 'functional') throw new Error('Unknown visual result');
          return [block];
        },
        {
          act: async () => ({
            observation: {
              text: edits.length > 1 ? '应付 26' : failure === 'visual' ? '等候' : '应付 27',
              controls: [],
            },
            atMs: 50,
            screenshot: png[2],
          }),
        },
      );
      reviewer.plan = async () => ({
        kind: 'checks',
        checks: [check, { ...check, id: 'c2', action: '再读一次' }],
      });
      const s = await studio(
        t,
        async ({ files }) => fixture(files['src/App.tsx']),
        async (req) => {
          edits.push(req);
          const files = { 'src/App.tsx': 'const label=' + edits.length };
          return { files, output: await req.compile({ files, signal: req.signal }), summary: '调整。' };
        },
        reviewer,
      );
      const state = await submit(s, { prompt: '制作点单页', baseBuildId: null });
      const [first, second] = state.runs[0].attempts;
      assert.equal(first.status, 'failed');
      assert.equal(first.steps[0].status, failure === 'visual' ? 'unverified' : 'failed');
      assert.equal(first.visual?.status, failure === 'visual' ? 'failed' : 'unverified');
      assert.equal(edits.length, 2);
      assert.deepEqual(edits[1].visualFailures ?? [], failure === 'visual' ? [block] : []);
      assert.equal(edits[1].failures?.length, failure === 'visual' ? 0 : 2);
      assert.equal(second.status, 'passed');
      assert.equal(second.steps.length, 2);
      assert.equal(state.versions.length, 1);
    },
  );
