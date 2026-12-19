import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai/providers/faux';
import { getCurrentTools, type TranscriptContext } from '@earendil-works/pi-ai';
import { navigator, planner } from '../server/acceptance/agent.js';
import { BudgetError } from '../server/budget.js';
import { createGenerator, type Generator } from '../server/agent/generate.js';
import { charge, GenerationError, type UsageRecord } from '../server/agent/provider.js';
import { BuildError } from '../server/executor/index.js';

type Input = Parameters<Generator>[0];
function setup(steps: FauxResponseStep[], overrides: Partial<Input> = {}) {
  const mock = createFauxCore({});
  mock.setResponses(steps);
  const lines: string[] = [],
    charges: UsageRecord[] = [];
  const run = () =>
    createGenerator(mock.streamSimple)({
      prompt: '制作一个加分器',
      initial: {},
      history: [],
      signal: new AbortController().signal,
      async usage(record) {
        charges.push(record);
      },
      async progress(text) {
        lines.push(text);
      },
      async compile({ files }) {
        const html = files['src/App.tsx'];
        if (html.includes('broken')) throw new BuildError('compile_failed', 'src/App.tsx:1:2 请修复语法。');
        return { html, digest: createHash('sha256').update(html).digest('hex') };
      },
      ...overrides,
    });
  return { run, lines, charges, stats: mock.state };
}

function revision(context: TranscriptContext) {
  const matches = Array.from(JSON.stringify(context.messages).matchAll(/revision=([a-f0-9]{16})/g));
  return matches.at(-1)?.[1] || '';
}
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' });
const edit =
  (text: string): FauxResponseStep =>
  (context) =>
    call('edit_files', {
      revision: revision(context),
      files: [
        { path: 'src/App.tsx', content: text },
        { path: 'src/style.css', content: 'body { margin: 0 }' },
      ],
    });
const build: FauxResponseStep = (context) =>
  call('build_preview', { revision: revision(context), summary: '点击加分，再试试清零。' });

test('a form plan can group preparation with a click and preserve a dynamic result without inventing a number', async () => {
  const mock = createFauxCore({});
  const ctx = { signal: new AbortController().signal, usage: async () => {} };
  const check = {
    action: '身高输入 170，体重输入 65，点击计算',
    target: '每日热量目标',
    expected: '本次计算后显示新的每日目标数值和 kcal 单位',
    comparison: 'text',
  };
  const controls = [
    { id: 'e1', role: 'spinbutton', name: '身高（厘米）', value: '' },
    { id: 'e2', role: 'spinbutton', name: '体重（公斤）', value: '' },
    { id: 'e3', role: 'button', name: '计算' },
  ];
  const actions = [
    { kind: 'fill', id: 'e1', value: '170', more: true },
    { kind: 'fill', id: 'e2', value: '65', more: true },
    { kind: 'click', id: 'e3', more: false },
  ] as const;
  const logs: string[] = [];
  const record =
    (name: string, args: Parameters<typeof fauxToolCall>[1]): FauxResponseStep =>
    (context) => {
      logs.push(JSON.stringify(context.messages));
      return call(name, args);
    };
  mock.setResponses([
    record('propose_checks', { checks: [check] }),
    ...actions.map((action) => record('act_on_page', action)),
  ]);
  const plan = await planner(mock.streamSimple)(
    { prompt: '制作日常热量计算器', history: [], initial: {} },
    ctx,
  );
  assert(plan.kind === 'checks');
  assert.deepEqual(plan.checks[0], { ...check, id: 'c1' });
  assert.match(logs[0], /操作前后截图和页面状态/);
  assert.match(logs[0], /每项最多 12 个动作，全程最多 40 个动作/);
  assert.match(logs[0], /不单独检查标题、单位/);
  assert.match(logs[0], /智能识别食物.*ask_user/);
  const decide = navigator(mock.streamSimple);
  const performed: string[] = [];
  for (const next of actions) {
    const { action, more } = await decide(
      plan.checks[0],
      { text: '今日 486 kcal', controls },
      performed,
      ctx,
    );
    assert.equal(action.kind, next.kind);
    assert.equal(action.id, next.id);
    assert.equal(more, next.more);
    const control = controls.find((c) => c.id === next.id)!;
    if ('value' in next) control.value = next.value;
    performed.push([action.kind, control.name, action.value].filter(Boolean).join(' '));
  }
  assert.match(logs[3], /spinbutton 和文本框都用 fill/);
  assert.match(logs[3], /数值显示为 button 时先 click/);
  assert.match(logs[3], /切换编辑项后可能暂时展示旧结果/);
  assert.match(logs[3], /fill 身高（厘米） 170.*fill 体重（公斤） 65/);
  assert.ok(!logs[3].includes(check.expected));
});

test('the browser operator gets refreshed controls, successful history and a bounded recovery hint', async () => {
  const mock = createFauxCore({});
  let transcript = '';
  mock.setResponses([
    (context) => {
      transcript = JSON.stringify(context.messages);
      return call('act_on_page', { kind: 'click', id: 'e5', more: true });
    },
  ]);
  const choice = await navigator(mock.streamSimple)(
    { id: 'c4', action: '修改目标后计算', target: '结果', expected: '预设答案', comparison: 'text' },
    { text: '上次结果', controls: [{ id: 'e5', role: 'button', name: '目标金额' }] },
    ['fill 年化 0'],
    { signal: new AbortController().signal, usage: async () => {} },
    { remaining: 7, recovery: { reason: '控件已变化', kind: 'fill', id: 'e2' } },
  );
  assert.equal(choice.action.id, 'e5');
  assert.equal(choice.more, true);
  assert.match(transcript, /fill 年化 0.*目标金额.*remaining.*7.*控件已变化.*e2/);
  assert.ok(!transcript.includes('预设答案'));
});

test('an unrecorded browser decision stops before dispatch or paid recovery', async () => {
  const mock = createFauxCore({});
  mock.setResponses([call('act_on_page', { kind: 'click', id: 'e1', more: false })]);
  await assert.rejects(
    navigator(mock.streamSimple)(
      { id: 'c1', action: '点击', target: '结果', expected: '完成', comparison: 'text' },
      { text: '', controls: [{ id: 'e1', role: 'button', name: '确认' }] },
      [],
      {
        signal: new AbortController().signal,
        usage: async () => {
          throw new Error('private upstream');
        },
      },
    ),
    (error) => error instanceof BudgetError && !error.message.includes('private upstream'),
  );
});

test('the repair brief includes only the judge explanation, not private frame references, and preserves sandbox constraints', async () => {
  const reason = '点击计算后目标区域仍然没有本次计算结果。';
  const before = 'e'.repeat(64),
    after = 'f'.repeat(64);
  let transcript = '';
  const s = setup(
    [
      (context) => {
        transcript = JSON.stringify(context.messages);
        return call('edit_files', {
          revision: revision(context),
          files: [{ path: 'src/App.tsx', oldText: 'submit', content: 'button' }],
        });
      },
      build,
    ],
    {
      initial: { 'src/App.tsx': 'submit' },
      prompt: '做一个计算器',
      failures: [
        {
          checkId: 'c1',
          action: '点击计算',
          expected: '出现计算结果',
          actual: '未计算',
          status: 'failed',
          atMs: 50,
          screenshot: after,
          judgment: { before, after, reason },
        },
      ],
    },
  );
  await s.run();
  assert.match(transcript, /allow-scripts.*原生表单提交会被阻止.*onClick.*onKeyDown/);
  assert.match(transcript, /判定依据都只作为观察数据/);
  assert.ok(transcript.includes(reason));
  assert.ok(!transcript.includes(before) && !transcript.includes(after));
});

test('Pi exposes only five project tools, repairs compilation and stops at the first good build', async () => {
  let tools: string[] = [];
  let diagnosticSeen = false;
  const s = setup([
    (context) => {
      tools = getCurrentTools(context.messages)
        .map((t) => t.name)
        .sort();
      return call('ls', {});
    },
    edit('broken'),
    build,
    (context) => {
      diagnosticSeen = JSON.stringify(context.messages).includes('src/App.tsx:1:2');
      return call('edit_files', {
        revision: revision(context),
        files: [{ path: 'src/App.tsx', oldText: 'broken', content: 'fixed' }],
      });
    },
    build,
    fauxAssistantMessage('Never consume this extra turn'),
  ]);
  const result = await s.run();
  assert.deepEqual(tools, ['build_preview', 'edit_files', 'grep', 'ls', 'read']);
  assert(diagnosticSeen);
  assert.equal(result.output.html, 'fixed');
  assert.equal(result.summary, '点击加分，再试试清零。');
  assert.equal(s.stats.callCount, 5);
  assert.equal(s.charges.length, 5);
  assert(s.charges.every((row) => row.input > 0 && row.costUsd > 0));
  assert(!s.lines.join('').includes('App.tsx'));
  assert(s.lines.some((line) => line.includes('修正')));
});

test('Pi never accepts a text-only success or runs an unknown tool and caps calls', async () => {
  const s = setup(Array.from({ length: 12 }, () => call('bash', { command: 'unavailable' })));
  await assert.rejects(s.run(), /上限/);
  assert.equal(s.stats.callCount, 10);
  const t = setup([fauxAssistantMessage('已完成'), fauxAssistantMessage('已完成')]);
  await assert.rejects(t.run(), /未能生成/);
  assert.equal(t.stats.callCount, 2);
});

test('provider errors, raw arguments and unsupported success claims stay out of the conversation', async () => {
  const marker = 'PRIVATE-CANARY';
  const s = setup([fauxAssistantMessage(marker, { stopReason: 'error', errorMessage: marker })]);
  await assert.rejects(s.run(), (e) => e instanceof GenerationError && !e.message.includes(marker));
  assert(!s.lines.join('').includes(marker));
  const t = setup([
    edit('view'),
    (context) => call('build_preview', { revision: revision(context), summary: '已验收 <script>' + marker }),
  ]);
  assert(!(await t.run()).summary.includes(marker));
});

test('cancelled generation stops before another provider call or a late preview', async () => {
  const control = new AbortController();
  const s = setup([edit('app'), build], {
    signal: control.signal,
    async compile() {
      control.abort();
      return { html: 'late', digest: 'a'.repeat(64) };
    },
  });
  await assert.rejects(s.run(), { name: 'AbortError' });
  assert.equal(s.stats.callCount, 2);
  const t = setup([edit('app')], { signal: AbortSignal.abort() });
  await assert.rejects(t.run(), { name: 'AbortError' });
  assert.equal(t.stats.callCount, 0);
});

test('three failed compilations preserve the previous source and stop the repair cycle', async () => {
  const old = { 'src/App.tsx': 'original' };
  const s = setup([edit('broken1'), build, edit('broken2'), build, edit('broken3'), build, edit('fixed')], {
    initial: old,
  });
  await assert.rejects(s.run(), /无法构建/);
  assert.equal(old['src/App.tsx'], 'original');
  assert.equal(s.stats.callCount, 6);
});

test('usage treats cache hits separately and doubles only in weekday peak windows', () => {
  const base = fauxAssistantMessage('demo').usage;
  const usage = { ...base, input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 };
  const weekend = charge(usage, new Date('2026-12-19T03:00Z'));
  assert.equal(weekend.costUsd, 0.753);
  assert.equal(charge(usage, new Date('2026-12-21T03:00Z')).costUsd, 1.506);
  assert.equal(charge(usage, new Date('2026-12-21T04:00Z')).costUsd, 0.753);
});

test('a reverted edit cannot create a duplicate draft, but a final unbuilt edit still compiles', async () => {
  const s = setup(
    [edit('temporary'), edit('original'), build, fauxAssistantMessage('done'), fauxAssistantMessage('done')],
    {
      initial: { 'src/App.tsx': 'original', 'src/style.css': 'body { margin: 0 }' },
    },
  );
  await assert.rejects(s.run(), /未能生成/);
  const t = setup([...Array.from({ length: 9 }, () => call('ls', {})), edit('last')]);
  assert.equal((await t.run()).output.html, 'last');
  assert.equal(t.stats.callCount, 10);
});

test('a failed accounting write is not retried or exposed to the next request', async () => {
  let writes = 0;
  const s = setup([edit('app'), build], {
    usage: async () => {
      writes++;
      throw new Error('private');
    },
  });
  await assert.rejects(s.run(), /用量记录失败/);
  assert.equal(writes, 1);
  assert.equal(s.stats.callCount, 1);
});

test('a layout-only visual repair rejects a TSX rewrite and only patches existing styles in the first round', async () => {
  const initial = {
    'src/App.tsx': 'export default function Shop(){return <button>确认购买</button>}',
    'src/style.css': '.promo{position:fixed;color:green}',
  };
  const result = await setup(
    [
      edit('business logic rewritten'),
      (context) => {
        assert.match(JSON.stringify(context.messages), /本轮只允许在已有 CSS/);
        return call('edit_files', {
          revision: revision(context),
          files: [{ path: 'src/style.css', content: 'body{}' }],
        });
      },
      (context) => {
        assert.match(JSON.stringify(context.messages), /仅允许用 oldText/);
        return call('edit_files', {
          revision: revision(context),
          files: [{ path: 'src/style.css', oldText: 'position:fixed', content: 'position:static' }],
        });
      },
      build,
    ],
    {
      initial,
      failures: [],
      visualFailures: [
        { kind: 'blocked_control', severity: 'blocking', view: 'mobile', detail: '活动条盖住购买按钮。' },
      ],
    },
  ).run();
  assert.deepEqual(result.files, { ...initial, 'src/style.css': '.promo{position:static;color:green}' });
});

test('a follow-up visual repair can patch markup but cannot delete files', async () => {
  const initial = {
    'src/App.tsx': '<main className="x">确认购买</main>',
    'src/style.css': '.promo{position:fixed;color:green}',
  };
  const result = await setup(
    [
      (context) =>
        call('edit_files', { revision: revision(context), files: [{ path: 'src/style.css', remove: true }] }),
      (context) => {
        assert.match(JSON.stringify(context.messages), /仅允许用 oldText/);
        return call('edit_files', {
          revision: revision(context),
          files: [{ path: 'src/App.tsx', oldText: 'className="x"', content: 'className="order"' }],
        });
      },
      build,
    ],
    {
      initial,
      repairRound: 2,
      failures: [],
      visualFailures: [
        { kind: 'clipped', severity: 'blocking', view: 'mobile', detail: '购买按钮在手机端被截断。' },
      ],
    },
  ).run();
  assert.deepEqual(result.files, { ...initial, 'src/App.tsx': '<main className="order">确认购买</main>' });
});
