import assert from 'node:assert/strict';
import test from 'node:test';
import { BudgetError } from '../server/budget.js';
import { VerifierError, type Action, type Observation } from '../server/verifier/index.js';
import { InvalidDecision, navigate, type Trace } from '../server/acceptance/navigation.js';
import type { Decide } from '../server/acceptance/agent.js';

const page: Observation = {
  text: '旧结果',
  controls: [{ id: 'e1', name: '生成规划', role: 'button' }],
};
const screenshot = Buffer.from('frame');
const click = { kind: 'click', id: 'e1' } as const;
const ctx = { signal: new AbortController().signal, usage: async () => {} };
const check = {
  id: 'c4',
  action: '改三个参数后点击生成规划',
  comparison: 'text' as const,
  target: '结果',
  expected: '20 个月',
};

function fixture(decide: Decide) {
  const dispatched: Action[] = [];
  const updates: string[] = [];
  const input: Parameters<typeof navigate>[0] = {
    page,
    ctx,
    check,
    decide,
    navigation: { cursor: 0, trace: [] },
    progress: async (message) => {
      updates.push(message);
    },
    session: {
      observe: async () => page,
      act: async (action) => {
        dispatched.push(action);
        return { atMs: dispatched.length * 100, screenshot, observation: page };
      },
    },
  };
  return { input, updates, dispatched };
}

test('one check can edit three click-to-edit fields and submit on the seventh action', async () => {
  const fields = ['预期年化', '每月追加', '目标金额'];
  const values = ['0', '1000', '120000'];
  const initial: Observation = {
    text: '上次规划 年化 6% 每月追加 0 目标 50000',
    controls: [
      ...fields.map((name, index) => ({ id: 'e' + (index + 2), name, role: 'button' })),
      ...page.controls,
    ],
  };
  const { input } = fixture(async (_, current, previous, _ctx, guidance) => {
    assert.equal(guidance?.remaining, 12 - previous.length);
    if (previous.length === 6) {
      assert.deepEqual(
        previous.filter((command) => command.startsWith('fill')),
        ['fill 预期年化 0', 'fill 每月追加 1000', 'fill 目标金额 120000'],
      );
      return { action: click, more: false };
    }
    const field = Math.floor(previous.length / 2);
    const { id, role } = current.controls[field];
    return {
      action: role === 'button' ? { kind: 'click', id } : { kind: 'fill', id, value: values[field] },
      more: true,
    };
  });
  input.page = initial;
  let atMs = 0;
  input.session.act = async (action) => {
    const observation = structuredClone(initial);
    if (action.kind === 'click' && action.id !== click.id) {
      const control = observation.controls.find((c) => c.id === action.id)!;
      control.role = 'textbox';
      control.id = 'e1' + action.id!.slice(1);
    }
    if (action.id === click.id) observation.text = '20 个月，收益 0 元';
    return { atMs: (atMs += 100), screenshot, observation };
  };
  const result = await navigate(input);
  assert.equal(result.issue, undefined);
  assert.equal(result.actions.length, 7);
  assert.equal(result.atMs, 100);
  assert.equal(result.captured.atMs, 700);
  assert.equal(result.page.text, '20 个月，收益 0 元');
});

test('a stale target refreshes controls and replans without replaying the successful prefix', async () => {
  let reads = 0;
  const { input, updates, dispatched } = fixture(async (_, current, previous, _ctx, guidance) => {
    if (!previous.length) return { action: click, more: true };
    assert.deepEqual(previous, ['click 生成规划']);
    if (!guidance?.recovery) return { action: { kind: 'fill', id: 'e1', value: '0' }, more: true };
    assert.equal(guidance.remaining, 10);
    assert.equal(guidance.recovery.kind, 'fill');
    assert.match(guidance.recovery.reason, /不支持/);
    return { action: { kind: 'fill', id: current.controls[0].id, value: '0' }, more: false };
  });
  input.session.observe = async () => {
    reads++;
    return { text: '', controls: [{ id: 'e7', name: '年化', role: 'textbox' }] };
  };
  const result = await navigate(input);
  assert.equal(result.issue, undefined);
  assert.equal(result.retries, 1);
  assert.equal(reads, 1);
  assert.equal(updates.length, 1);
  assert.equal(input.navigation.cursor, 3);
  assert.deepEqual(dispatched, [click, { kind: 'fill', id: 'e7', value: '0' }]);
  assert.deepEqual(
    result.actions.map((a) => a.id),
    ['e1', 'e7'],
  );
});

test('target and malformed decisions stop after two corrections, never leaking the internal error', async () => {
  for (const kind of ['target', 'navigation']) {
    const { input, updates } = fixture(async () => {
      if (kind === 'navigation') throw new InvalidDecision('private upstream');
      return { action: click, more: false };
    });
    input.start = { observation: page, screenshot };
    let reads = 0;
    input.session.observe = async () => {
      reads++;
      return page;
    };
    input.session.act = async () => {
      throw new VerifierError('target');
    };
    const result = await navigate(input);
    assert.equal(result.issue, kind);
    assert.equal(result.retries, 2);
    assert.equal(input.navigation.cursor, 3);
    assert.equal(reads, 2);
    assert.equal(updates.length, 2);
    assert.equal(result.actions.length, 0);
    assert.equal(result.captured.screenshot, screenshot);
    assert.doesNotMatch(JSON.stringify({ result, updates }), /private upstream/);
  }
});

test('the 12th action can finish but no 13th or 41st action is dispatched, even to capture evidence', async () => {
  const overflow = fixture(async () => ({ action: click, more: true }));
  assert.equal((await navigate(overflow.input)).issue, 'action_limit');
  assert.equal(overflow.dispatched.length, 12);
  let count = 12;
  const { input, dispatched } = fixture(async (_, _page, previous) => ({
    action: click,
    more: previous.length + 1 < count,
  }));
  for (const length of [12, 12, 12, 4]) {
    count = length;
    assert.equal((await navigate(input)).issue, undefined);
  }
  const limit = await navigate(input);
  assert.equal(limit.issue, 'action_limit');
  assert.equal(limit.atMs, 4000);
  assert.equal(input.navigation.cursor, 40);
  assert.equal(dispatched.length, 40);
});

test('a new recording can reuse an identical trace but must forget the suffix after divergence', async () => {
  const trace: Trace = [];
  let decisions = 0;
  for (const initial of ['first', 'first', 'different']) {
    const { input } = fixture(async (_, _page, previous) => {
      decisions++;
      return { action: click, more: previous.length === 0 };
    });
    input.navigation.trace = trace;
    input.page = { ...page, text: initial };
    const result = await navigate(input);
    assert.equal(result.issue, undefined);
    assert.equal(result.actions.length, 2);
  }
  assert.equal(decisions, 4);
});

test('budget, timeouts, cancellation and transport failures never retry a browser decision', async () => {
  for (const [error, issue] of [
    [new BudgetError('private'), 'budget'],
    [new DOMException('private', 'TimeoutError'), 'timeout'],
    [new Error('unexpected response'), 'navigation'],
  ] as const) {
    const { input, updates } = fixture(async () => {
      throw error;
    });
    input.start = { observation: page, screenshot };
    const result = await navigate(input);
    assert.equal(result.issue, issue);
    assert.equal(input.navigation.cursor, 1);
    assert.equal(updates.length, 0);
  }
  const control = new AbortController();
  const { input, dispatched } = fixture(async () => {
    control.abort();
    return { action: click, more: false };
  });
  input.ctx = { ...ctx, signal: control.signal };
  await assert.rejects(navigate(input), { name: 'AbortError' });
  assert.deepEqual(dispatched, []);
  const broken = fixture(async () => ({ action: click, more: false }));
  broken.input.session.act = async () => {
    throw new VerifierError('session');
  };
  await assert.rejects(navigate(broken.input), { code: 'session' });
  assert.equal(broken.input.navigation.cursor, 1);
});
