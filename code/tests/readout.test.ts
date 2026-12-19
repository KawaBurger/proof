import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import sharp from 'sharp';
import { compare } from '../server/acceptance/checks.js';
import { evidenceStore } from '../server/acceptance/evidence.js';
import { readoutLocator } from '../server/acceptance/readout.js';
import { acceptance, review, type Acceptance } from '../server/acceptance/review.js';
import type { Check } from '../server/acceptance/types.js';
import type { Session } from '../server/verifier/index.js';
import { temp } from './studio.js';

const check: Check = {
  id: 'c1',
  action: '再生成一个苹果',
  target: '苹果数量',
  expected: '1',
  comparison: 'amount',
};
const ctx = { signal: new AbortController().signal, usage: async () => {} };
const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: 'teal' } })
  .png()
  .toBuffer();
const video = Buffer.from('1a45dfa301', 'hex');
const page = { text: '水果篮\n已收集 2 枚\n生成苹果', controls: [] };
const submit = (args: Parameters<typeof fauxToolCall>[1]) =>
  fauxAssistantMessage(fauxToolCall('locate_readout', args), { stopReason: 'toolUse' });
const choice = { index: 1, quote: '已收集 2 枚' };

test('existing amount and text checks can read a standalone count, including a separate unit line', () => {
  for (const comparison of ['amount', 'text'] as const) {
    for (const [expected, text] of [
      ['1', '苹果计数器\n1 个苹果\n生成苹果'],
      ['2', '苹果计数器\n２\n个苹果\n生成苹果'],
    ]) {
      assert.deepEqual(compare({ ...check, comparison, expected }, '', text), {
        actual: expected,
        status: 'passed',
      });
    }
    for (const text of ['10 个苹果', '苹果数量：10']) {
      assert.deepEqual(compare({ ...check, comparison }, '', text), { actual: '10', status: 'failed' });
    }
    for (const text of [
      '1 个苹果派',
      '添加 1 个苹果',
      '1 个苹果\n2 个苹果',
      '苹果数量 1 苹果数量 2',
      '1.1 个苹果',
      '1 个青苹果',
      '青苹果数量 1',
    ]) {
      assert.equal(compare({ ...check, comparison }, '', text).status, 'unverified', text);
    }
  }
  assert.equal(
    compare({ ...check, comparison: 'text', expected: '1个苹果' }, '', '1 个苹果').status,
    'passed',
  );
});

test('readout receives only target, candidate lines and one raster; its answer must be an exact unique quote', async () => {
  const mock = createFauxCore({});
  const locate = readoutLocator(mock.streamSimple);
  let transcript = '',
    names: string[] = [];
  mock.setResponses([
    (context) => {
      names = getCurrentTools(context.messages).map((tool) => tool.name);
      transcript = JSON.stringify(context.messages);
      return submit(choice);
    },
    submit({ ...choice, quote: '2' }),
    submit({ ...choice, quote: '已收集 1 枚' }),
    submit({ ...choice, index: 2 }),
    submit({ ...choice, passed: true }),
    fauxAssistantMessage('通过'),
    fauxAssistantMessage([fauxToolCall('locate_readout', choice), fauxToolCall('locate_readout', choice)], {
      stopReason: 'toolUse',
    }),
  ]);
  assert.equal(await locate(check.target, page, png, ctx), '2');
  assert.deepEqual(names, ['locate_readout']);
  assert.match(transcript, /苹果数量/);
  assert.equal(transcript.match(/"type":"image"/g)?.length, 1);
  assert.doesNotMatch(transcript, /再生成一个苹果|水果篮|expected|生成苹果/);
  for (let i = 0; i < 6; i++) assert.equal(await locate(check.target, page, png, ctx), undefined);
  assert.equal(mock.state.callCount, 7);
});

test('ambiguous, private, instruction and control text do not trigger a model request', async () => {
  const mock = createFauxCore({});
  const locate = readoutLocator(mock.streamSimple);
  for (const text of [
    '1 个苹果\n1 个苹果',
    '1 个苹果\n2个苹果',
    '苹果数量 1\n苹果数量 2',
    '青苹果数量 1',
    '点击增加 1 个苹果',
    '已收集 1/3',
    '最大 1 当前 2',
    'fake@example.com\n收集 1 枚',
    'sk-' + 'abcd'.repeat(8) + '\n收集 1 枚',
  ]) {
    assert.equal(await locate(check.target, { ...page, text }, png, ctx), undefined);
  }
  await locate(
    check.target,
    { ...page, controls: [{ role: 'button', id: 'e1', name: choice.quote }] },
    png,
    ctx,
  );
  assert.equal(mock.state.callCount, 0);
});

async function inspect(
  t: TestContext,
  options: Partial<Session>,
  engine: Partial<Acceptance>,
  visual = false,
) {
  return review({
    ...ctx,
    engine: {
      ready: async () => true,
      plan: undefined,
      open: async () => ({
        observe: async () => page,
        act: async () => ({ observation: page, atMs: 5, screenshot: png }),
        finish: async () => ({ durationMs: 500, video }),
        close: async () => {},
        ...options,
      }),
      decide: async () => ({ action: { kind: 'observe' }, more: false }),
      ...engine,
    },
    evidence: evidenceStore(await temp(t)),
    progress: async () => {},
    build: { id: 'b1', digest: 'd'.repeat(64) },
    checks: [check],
    html: 'test',
    sample: false,
    ...(visual && { visual: { mode: 'full' as const, prompt: '水果计数器' } }),
  });
}

test('a located mismatch fails by program comparison, with no repeat charge on an identical recording retry', async (t) => {
  const mock = createFauxCore({});
  mock.setResponses([submit(choice)]);
  let finishes = 0;
  const result = await inspect(
    t,
    { finish: async () => ({ durationMs: finishes++ ? 500 : 0, video }) },
    { locate: acceptance(undefined, mock.streamSimple).locate },
  );
  assert.equal(result.status, 'failed');
  assert.equal(result.steps[0].actual, '2');
  assert.equal(finishes, 2);
  assert.equal(mock.state.callCount, 1);
});

test('no paid location for failed actions, private frames or deterministic observations', async (t) => {
  let calls = 0;
  const locate = async () => {
    calls++;
    return '1';
  };
  const missing = await inspect(t, {}, { locate, decide: undefined });
  assert.equal(missing.status, 'unverified');
  const privateFrame = await inspect(
    t,
    { act: async () => ({ observation: page, atMs: 5, screenshot: png, sensitive: true }) },
    { locate },
  );
  assert.equal(privateFrame.status, 'unverified');
  const local = await inspect(
    t,
    { act: async () => ({ observation: { ...page, text: '1 个苹果' }, atMs: 5, screenshot: png }) },
    { locate },
  );
  assert.equal(local.status, 'passed');
  assert.equal(calls, 0);
});

test('a confirmed defect survives an inconclusive independent review, with no unverified repair hints', async (t) => {
  const visual: Session['visual'] = async () => [
    { view: 'desktop', screenshot: png, issues: [{ kind: 'blank', detail: '首屏空白。' }] },
    { view: 'mobile', screenshot: png, issues: [] },
  ];
  const visualOnly = await inspect(t, { visual }, { judge: async () => [] }, true);
  assert.equal(visualOnly.steps[0].status, 'unverified');
  assert.equal(visualOnly.visual?.status, 'failed');
  assert.equal(visualOnly.status, 'failed');
  const functionalOnly = await inspect(
    t,
    { visual, act: async () => ({ observation: { ...page, text: '2 个苹果' }, atMs: 5, screenshot: png }) },
    {},
    true,
  );
  assert.equal(functionalOnly.steps[0].status, 'failed');
  assert.equal(functionalOnly.visual?.status, 'unverified');
  assert.deepEqual(functionalOnly.visual?.issues, []);
  assert.equal(functionalOnly.status, 'failed');
});
