import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { planner, type SessionContext } from '../server/acceptance/agent.js';
import { deepSeek, flash, GenerationError, planPro } from '../server/agent/provider.js';
import { BudgetError } from '../server/budget.js';

const brief = { prompt: '星星计数器，点击收集星星加一', history: [], initial: {} };
const args = (target: string) =>
  JSON.stringify({ checks: [{ action: '点击收集星星', target, comparison: 'amount', expected: '1' }] });
const valid = args('计数');
const malformed = args('discarded-response') + ']}';

// Feed Pi the actual malformed argument string, before JSON parsing or tool validation.
function setup(t: TestContext, ...responses: string[]) {
  const requests: string[] = [];
  const usage: number[] = [];
  const ctx: SessionContext = {
    signal: new AbortController().signal,
    async usage(record) {
      usage.push(record.output);
    },
  };
  const plan = planner(deepSeek('offline-test-key'));
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    requests.push(String(init?.body));
    const call = { name: 'propose_checks', arguments: responses.shift() };
    const delta = {
      role: 'assistant',
      tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: call }],
    };
    const event = {
      id: 'mock',
      choices: [{ index: 0, delta, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 10 + requests.length },
    };
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  });
  return { run: () => plan(brief, ctx), ctx, requests, usage };
}

test('valid planning arguments need only one request', async (t) => {
  const { run, requests, usage } = setup(t, valid);
  assert.equal((await run()).kind, 'checks');
  assert.equal(requests.length, 1);
  assert.deepEqual(usage, [11]);
});

test('trailing brackets trigger a fresh plan without replaying malformed model output', async (t) => {
  const { run, requests, usage } = setup(t, malformed, valid);
  const plan = await run();
  assert(plan.kind === 'checks');
  assert.equal(plan.checks[0].target, '计数');
  assert.equal(requests.length, 2);
  assert.deepEqual(
    requests.map((r) => JSON.parse(r).model),
    [flash.id, planPro.id],
  );
  assert.equal(JSON.parse(requests[1]).max_tokens, planPro.maxTokens);
  assert.match(requests[1], /星星计数器/);
  assert.doesNotMatch(requests[1], /discarded-response/);
  assert.deepEqual(usage, [11, 12]);
});

test('the planner stops after two malformed replies and never exposes their content', async (t) => {
  const { run, requests, usage } = setup(t, malformed, malformed, valid);
  await assert.rejects(run(), (error) => {
    assert(error instanceof GenerationError);
    assert.doesNotMatch(error.message, /discarded-response/);
    return true;
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(usage, [11, 12]);
});

test('a failed usage record prevents the planner from spending on a retry', async (t) => {
  const { run, requests, ctx } = setup(t, malformed, valid);
  ctx.usage = async () => {
    throw new Error('recording failed');
  };
  await assert.rejects(run(), BudgetError);
  assert.equal(requests.length, 1);
});

test('cancellation after the initial attempt prevents a paid second call', async (t) => {
  const { run, requests, ctx } = setup(t, malformed, valid);
  const controller = new AbortController();
  ctx.signal = controller.signal;
  ctx.usage = async () => controller.abort();
  await assert.rejects(run(), { name: 'AbortError' });
  assert.equal(requests.length, 1);
});
