import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readEvents } from '../web/client.js';

function stream(text: string, fragment = false) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const bytes = new TextEncoder().encode(text);
      if (fragment) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      else controller.enqueue(bytes);
      controller.close();
    },
  });
}

test('studio recovers SSE records split inside Unicode and ignores replayed events and heartbeats', async () => {
  const events = [
    ': heartbeat\r\n\r\n',
    'id: 2\ndata: {"seq":2}\n\n',
    'id: 3\r\nevent: progress\r\ndata: {"seq":3,\r\ndata: "data":{"summary":"正在制作"}}\r\n\r\n',
    'id: 3\ndata: {"seq":3}\n\n',
    'id: 4\ndata: {"seq":4}\n\n',
    'id: 5\ndata: {"seq":5',
  ].join('');
  for (const fragment of [false, true]) {
    const records = [];
    for await (const event of readEvents(stream(events, fragment), 2)) records.push(event);
    assert.deepEqual(records, [{ seq: 3, data: { summary: '正在制作' } }, { seq: 4 }]);
  }
});

test('studio cancels its stream when leaving the workspace before the next event', async () => {
  let cancelled = false;
  const feed = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"seq":1}\n\n'));
    },
    cancel() {
      cancelled = true;
    },
  });
  for await (const event of readEvents(feed, 0)) {
    assert.equal(event.seq, 1);
    break;
  }
  assert.equal(cancelled, true);
});

test('studio sends the latest draft ID with edits and keeps project credentials out of stream URLs', async (t) => {
  const { events, generate } = await import('../web/client.js');
  const access = { projectId: 'work', token: 'fake-project-ticket', name: 'test' };
  const calls: Array<{ url: string; init: RequestInit }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/runs')) return Response.json({ status: 'running' });
    return new Response('id: 7\ndata: {"seq":7}\n\n', {
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
  });
  await generate(access, '修改金额', 'draft-2');
  const records = [];
  for await (const event of events(access, 6, new AbortController().signal)) records.push(event.seq);
  assert.deepEqual(records, [7]);
  assert.deepEqual(
    calls.map((c) => c.url),
    ['/api/projects/work/runs', '/api/projects/work/events?after=6'],
  );
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { prompt: '修改金额', baseBuildId: 'draft-2' });
  for (const { init } of calls)
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + access.token);
  assert.equal(new Headers(calls[1].init.headers).get('accept'), 'text/event-stream');
});
