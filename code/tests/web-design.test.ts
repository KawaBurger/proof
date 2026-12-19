import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  chooseDesign,
  containsCredential,
  evidence,
  generate,
  preview,
  type Design,
  type Frame,
  type Health,
} from '../web/client.js';
import { chosenPicture, DesignBoard, editImages, ImageOptions } from '../web/design.js';
import { readPick, Reference, submission } from '../web/picker.js';
import { readMedia } from '../web/ui.js';

const access = { projectId: 'work', name: '咖啡小铺', token: 'project-test-ticket' };
const design: Design = {
  status: 'waiting',
  batch: 'batch-a',
  round: 1,
  options: [
    {
      id: 'a',
      title: '插画菜单',
      description: '从手绘单品开始选购',
      status: 'ready',
      digest: 'a'.repeat(64),
    },
    {
      id: 'b',
      title: '快速点单',
      description: '并排展示加减按钮和价格',
      status: 'failed',
      error: '结果待确认',
    },
    { id: 'c', title: '单品特写', description: '展示饮品的细节', status: 'failed', retryable: true },
  ],
};

function board(state: Design) {
  return renderToStaticMarkup(
    createElement(DesignBoard, {
      access,
      design: state,
      disabled: false,
      choose: () => {},
    }),
  );
}
test('design choices distinguish drawing, waiting and charge-uncertain requests', () => {
  const drawing = board({ ...design, status: 'drawing' });
  assert.match(drawing, /正在出稿 · 1 \/ 3/);
  assert.match(drawing, /disabled="" aria-label="用这版 · 插画菜单"/);
  assert.doesNotMatch(drawing, /换一组|帮我选|重试失败/);
  const waiting = board(design);
  assert.match(waiting, /静态设计稿 · 第 1 组/);
  assert.match(waiting, /结果待确认/);
  assert.match(waiting, /只重试失败稿 · 每张约 ¥0.10/);
  assert.match(waiting, /换一组 · 约 ¥0.30/);
  assert.match(waiting, /帮我选/);
  assert.match(waiting, /补充意见/);
  assert.match(waiting, /跳过选稿/);
  assert.match(waiting, /选稿操作/);
  assert.match(waiting, /回到稿件/);
  assert.doesNotMatch(waiting, /project-test-ticket|disabled="" aria-label="用这版 · 插画菜单"/);
  const lastRound = board({ ...design, round: 2, options: design.options.slice(0, 2) });
  assert.doesNotMatch(lastRound, /换一组|重试失败/);
  assert.match(lastRound, /disabled="" aria-label="用这版 · 快速点单"/);
  assert.equal(chosenPicture({ ...design, chosen: 'a' }), undefined);
  assert.equal(chosenPicture({ ...design, status: 'selected', chosen: 'b' }), undefined);
  assert.equal(
    chosenPicture({ ...design, status: 'selected', chosen: 'a' })?.digest,
    design.options[0].digest,
  );
});
test('image options reflect configured providers and separate the expense of each opt-in', () => {
  const health: Health = {
    ready: true,
    builder: true,
    database: true,
    mode: 'agent',
    modelConfigured: true,
    pixabay: true,
    images: true,
  };
  const render = (config: Health) =>
    renderToStaticMarkup(
      createElement(ImageOptions, {
        health: config,
        disabled: false,
        update: () => {},
        value: { design: true, search: false, assets: false },
      }),
    );
  const all = render(health);
  assert.doesNotMatch(all, /自动重绘/);
  assert.match(all, /先选设计稿/);
  assert.match(all, /先看整页效果，再选版式/);
  assert.match(all, /为网页绘制插画或商品图/);
  assert.match(all, /3 张约 ¥0.30/);
  assert.match(all, /最多 3 张约 ¥0.30/);
  assert.match(all, /Pixabay/);
  assert.equal(all.match(/checked=""/g)?.length, 1);
  assert.doesNotMatch(render({ ...health, images: false }), /先选设计稿|按需生成/);
  assert.equal(render({ ...health, images: false, pixabay: false }), '');
  assert.equal(render({ ...health, mode: 'fixture' }), '');
  assert.equal(containsCredential(['sk', 'aaaaaaaaaa.bbbbbbb.ccccccc'].join('-')), true);
});

test('edits offer only optional artwork and search, with no extra charge alongside a single redraw', () => {
  const health: Health = {
    ready: true,
    builder: true,
    database: true,
    mode: 'agent',
    modelConfigured: true,
    pixabay: true,
    images: true,
  };
  const none = { design: false, assets: false, search: false };
  const html = renderToStaticMarkup(
    createElement(ImageOptions, {
      health,
      value: none,
      editing: true,
      disabled: false,
      update: () => {},
    }),
  );
  assert.match(html, /本次配图/);
  assert.match(html, /按需生成配图/);
  assert.match(html, /最多 3 张约 ¥0.30/);
  assert.match(html, /从 Pixabay 配图/);
  assert.doesNotMatch(html, /先选设计稿|checked=/);
  assert.deepEqual(editImages(health, none), {});
  const both = { design: true, assets: true, search: true };
  const consent = renderToStaticMarkup(
    createElement(ImageOptions, { health, value: both, editing: true, disabled: false, update: () => {} }),
  );
  assert.match(consent, /自动重绘，计入本轮 3 张配图额度/);
  assert.deepEqual(editImages(health, both), { assets: true, search: true });
  assert.deepEqual(editImages({ ...health, images: false }, both), { search: true });
  assert.deepEqual(editImages({ ...health, pixabay: false }, both), { assets: true });
  assert.deepEqual(editImages(health, both, true), {});
});

test('project artwork can be read only as authenticated digest-matched raster bytes', async (t) => {
  const bytes = 'test-picture';
  const digest = createHash('sha256').update(bytes).digest('hex');
  const signal = new AbortController().signal;
  let content = bytes,
    mime = 'image/webp';
  const fetch = t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, '/api/projects/work/images/' + digest);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + access.token);
    assert.equal(init.signal, signal);
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    return new Response(content, { headers: { 'content-type': mime } });
  });
  const read = () => evidence(access, digest, 'project-image', signal);
  await assert.rejects(evidence(access, '../private', 'project-image', signal), /编号无效/);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await read()).type, mime);
  for (const type of ['image/jpeg', 'image/png']) {
    mime = type;
    assert.equal(await (await read()).text(), bytes);
  }
  mime = 'image/svg+xml';
  await assert.rejects(read(), /没有找到/);
  mime = 'image/jpeg';
  content = 'other';
  await assert.rejects(read(), /记录不符/);
});

test('only verified project artwork is shared across views of the same project and credential', async (t) => {
  const bytes = 'artwork-shared-by-three-views';
  const digest = createHash('sha256').update(bytes).digest('hex');
  const signal = new AbortController().signal;
  const fetch = t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(init.cache, 'no-store');
    assert.doesNotMatch(path, /project-test-ticket/);
    const type = new Headers(init.headers).get('accept')!;
    return new Response(bytes, { headers: { 'content-type': type.includes(',') ? 'image/webp' : type } });
  });
  const read = (a = access, refresh = false) => readMedia(a, digest, 'project-image', signal, refresh);
  const [chat, board] = await Promise.all([read(), read({ ...access })]);
  assert.equal(chat, board);
  assert.equal(await read(), chat);
  assert.equal(fetch.mock.callCount(), 1);
  await read({ ...access, projectId: 'other' });
  await read({ ...access, token: 'rotated' });
  assert.equal(fetch.mock.callCount(), 3);
  const refreshed = await read(access, true);
  assert.notEqual(refreshed, chat);
  assert.equal(await read(), refreshed);
  assert.equal(fetch.mock.callCount(), 4);
  for (const type of ['image/png', 'video/webm'] as const)
    await Promise.all([readMedia(access, digest, type, signal), readMedia(access, digest, type, signal)]);
  assert.equal(fetch.mock.callCount(), 8);
});

test('one view can leave a shared download and the last one cancels it without poisoning retries', async (t) => {
  const bytes = 'artwork-cancel';
  const digest = createHash('sha256').update(bytes).digest('hex');
  const requests: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', async (_: string, init: RequestInit) => {
    const signal = init.signal!;
    requests.push(signal);
    if (requests.length === 1)
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    return new Response(bytes, { headers: { 'content-type': 'image/webp' } });
  });
  const read = (controller: AbortController) => readMedia(access, digest, 'project-image', controller.signal);
  const first = new AbortController();
  const second = new AbortController();
  const a = read(first);
  const b = read(second);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].aborted, false);
  second.abort();
  assert.equal(requests[0].aborted, true);
  const replacement = read(new AbortController());
  await assert.rejects(b, { name: 'AbortError' });
  assert.equal(await read(new AbortController()), await replacement);
  assert.equal(requests.length, 2);
});

test('bad image data is retried and successful artwork expires from memory', async (t) => {
  const bytes = 'artwork-temporary';
  const digest = createHash('sha256').update(bytes).digest('hex');
  const read = () => readMedia(access, digest, 'project-image', new AbortController().signal);
  let mime = 'image/svg+xml', body = bytes;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response(body, { headers: { 'content-type': mime } }));
  await assert.rejects(read(), /没有找到/);
  mime = 'image/webp';
  body = 'wrong';
  await assert.rejects(read(), /记录不符/);
  body = bytes;
  const result = await read();
  assert.equal(await read(), result);
  t.mock.timers.tick(60_001);
  assert.notEqual(await read(), result);
  assert.equal(fetch.mock.callCount(), 4);
  t.mock.timers.tick(60_001);
});

const frame: Frame = { url: 'https://preview.example.test', ticket: 'bridge-ticket', channel: 'channel' };
const payload = {
  type: 'proof:picked',
  channel: frame.channel,
  image: true,
  replaceable: true,
  token: 'T'.repeat(32),
  label: '燕麦拿铁',
  path: '/invalid',
  prompt: 'untrusted',
};
const source = {} as Window;
function event(data: unknown = payload, origin = 'null') {
  return { data, source, origin } as MessageEvent;
}
test('inspection rejects messages outside this opaque frame, channel and token format', () => {
  assert.equal(readPick(event(), null, frame), undefined);
  assert.equal(readPick(event(), {} as Window, frame), undefined);
  assert.equal(readPick(event(payload, frame.url), source, frame), undefined);
  for (const invalid of [
    null,
    'not-an-object',
    { ...payload, type: 'proof:missed' },
    { ...payload, channel: 'other' },
    { ...payload, token: 'wrong' },
    { ...payload, token: '/'.repeat(32) },
    { ...payload, label: '   ' },
    { ...payload, image: 'false' },
    { ...payload, replaceable: 0 },
  ])
    assert.equal(readPick(event(invalid), source, frame), undefined);
});
test('an image pick is a removable reference, and a paid redraw needs explicit single-item consent', () => {
  const selection = readPick(event(), source, frame)!;
  assert.equal(selection.label, payload.label);
  assert.equal(selection.replaceImage, false);
  const body = { ticket: frame.ticket, token: payload.token, scope: 'one' };
  assert.deepEqual(submission(selection), body);
  assert.deepEqual(submission({ ...selection, replaceImage: true }), { ...body, replaceImage: true });
  assert.deepEqual(submission({ ...selection, scope: 'all', replaceImage: true }), { ...body, scope: 'all' });
  assert.deepEqual(submission({ ...selection, image: false, replaceImage: true }), body);
  const html = renderToStaticMarkup(
    createElement(Reference, {
      item: selection,
      images: true,
      active: true,
      change: () => {},
    }),
  );
  assert.match(html, /燕麦拿铁/);
  assert.match(html, /移除引用/);
  assert.match(html, /只改这一项/);
  assert.match(html, /参照原图重绘 · 约 ¥0.10/);
  assert.doesNotMatch(html, /checked=""|bridge-ticket|untrusted|invalid/);
});

test('a new design, choice, inspection and targeted historical edit use distinct project commands', async (t) => {
  const calls: [string, unknown][] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + access.token);
    calls.push([path, JSON.parse(String(init.body))]);
    return Response.json({});
  });
  const initial = { design: true, assets: false, search: true };
  const choice = { action: 'select' as const, optionId: 'a', batch: design.batch, feedback: '采用紧凑列表' };
  await generate(access, '咖啡摊', null, initial);
  await chooseDesign(access, 'job', choice);
  await preview(access, 'build');
  const selection = submission(readPick(event(), source, frame)!);
  await generate(access, '这个调到 25 元', 'build', { fromVersionId: 'v2', selection });
  assert.deepEqual(calls, [
    ['/api/projects/work/runs', { prompt: '咖啡摊', baseBuildId: null, ...initial }],
    ['/api/projects/work/runs/job/design', choice],
    ['/api/projects/work/builds/build/preview', { inspect: true }],
    [
      '/api/projects/work/runs',
      { prompt: '这个调到 25 元', baseBuildId: 'build', fromVersionId: 'v2', selection },
    ],
  ]);
});
