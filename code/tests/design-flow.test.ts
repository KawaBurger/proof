import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { ImageProviderError } from '../server/images/providers.js';
import { inspectFrames, replaceSingleAsset, sourceTargets, withSelection } from '../server/inspect.js';
import { coffeeFiles } from '../server/jobs.js';
import { readStream, studio, fixture } from './studio.js';
import type { Generator } from '../server/agent/generate.js';
import type { MediaApi } from '../server/images/service.js';
import { freeze } from '../server/acceptance/checks.js';
import { randomUUID } from 'node:crypto';

const opts = { skip: !process.env.DATABASE_URL };
const white = await sharp({ create: { height: 10, width: 10, channels: 3, background: 'white' } })
  .webp()
  .toBuffer();
const checks = freeze([{ action: '查看应付金额', target: '应付', expected: '26', comparison: 'amount' }]);
const item = { name: '燕麦拿铁', id: 'oat' };
async function setup(t: TestContext, draw: MediaApi['draw'] = async () => ({ bytes: white })) {
  let generations = 0,
    plans = 0;
  const inputs: Parameters<Generator>[0][] = [];
  const s = await studio(
    t,
    async ({ files }) => fixture('<html><head></head><body>' + files['src/App.tsx'] + '</body></html>'),
    async (req) => {
      generations++;
      inputs.push(req);
      const files = {
        'src/App.tsx': 'const x=' + JSON.stringify(item) + '; export default ()=> <p>应付 26</p>',
      };
      return { files, summary: '已完成页面。', output: await req.compile({ files, signal: req.signal }) };
    },
    {
      plan: async () => {
        plans++;
        return { kind: 'checks', checks };
      },
      decide: undefined,
      ready: async () => false,
      open: async () => {
        throw new Error('unused');
      },
    },
    { draw },
  );
  const { base, owner, request } = s;
  const create = async (prompt = '制作点单页面') => {
    const r = await request(base + '/runs', owner.token, { prompt, baseBuildId: null, design: true });
    assert.equal(r.status, 202);
    return (await r.json()).id as string;
  };
  const wait = async (after = 0) => readStream(await s.stream({ after }), owner.token);
  const send = (id: string, body: object) => request(base + '/runs/' + id + '/design', owner.token, body);
  return {
    ...s,
    create,
    wait,
    send,
    inputs,
    get builds() {
      return generations;
    },
    get plans() {
      return plans;
    },
  };
}

test(
  'designs pause before writing, survive restarting, bind the selected image and accept one concurrent choice',
  opts,
  async (t) => {
    let drawings = 0;
    const s = await setup(t, async () => {
      drawings++;
      return { bytes: white };
    });
    const id = await s.create();
    assert.equal((await s.wait()).at(-1)?.type, 'run.waiting');
    const state = await s.get();
    const design = state.runs[0].design;
    assert.equal(design.status, 'waiting');
    assert.deepEqual([s.builds, drawings, state.builds.length, state.versions.length], [0, 3, 0, 0]);
    assert.equal(state.runs[0].metadata, undefined);
    await s.restart();
    assert.deepEqual(await s.get(), state);
    const digest = design.options[0].digest;
    const picture = await s.request(s.base + '/images/' + digest, s.owner.token);
    assert.equal(picture.headers.get('content-type'), 'image/webp');
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), white);
    const other = await s.make();
    assert.equal(
      (await s.request('/projects/' + other.projectId + '/images/' + digest, other.token)).status,
      404,
    );
    assert.equal(
      (await s.request(s.base + '/runs/' + id + '/answer', s.owner.token, { answer: '绕过选稿' })).status,
      409,
    );
    const choice = {
      action: 'select',
      optionId: design.options[1].id,
      batch: design.batch,
      feedback: '保留细线边框',
    };
    assert.equal((await s.send(id, { ...choice, optionId: randomUUID() })).status, 409);
    const replies = await Promise.all([s.send(id, choice), s.send(id, choice)]);
    assert.deepEqual(replies.map((r) => r.status).sort(), [202, 409]);
    await s.wait(state.lastSeq);
    assert.deepEqual([s.builds, s.plans, drawings], [1, 1, 3]);
    assert.deepEqual(s.inputs[0].reference, white);
    assert.match(s.inputs[0].prompt, /保留细线边框/);
    assert.deepEqual(s.inputs[0].checks, checks);
    assert.equal((await s.get()).runs[0].design.chosen, choice.optionId);
  },
);

test(
  'only explicit rejections can retry, unknown charges cannot repeat, and a second set invalidates the first',
  opts,
  async (t) => {
    let draws = 0;
    const s = await setup(t, async () => {
      draws++;
      if (draws === 1) throw new ImageProviderError('rejected', true);
      if (draws === 2) throw new Error('unknown');
      return { bytes: white };
    });
    const id = await s.create();
    await s.wait();
    const first = await s.get();
    const a = first.runs[0].design;
    assert.deepEqual(
      a.options.map((x: { retryable?: boolean }) => x.retryable),
      [true, false, undefined],
    );
    assert.equal((await s.send(id, { action: 'retry', batch: a.batch })).status, 202);
    await s.wait(first.lastSeq);
    const second = await s.get();
    assert.equal(draws, 4);
    const b = second.runs[0].design;
    assert.equal((await s.send(id, { action: 'retry', batch: b.batch })).status, 409);
    assert.equal((await s.send(id, { action: 'regenerate', batch: b.batch })).status, 202);
    await s.wait(second.lastSeq);
    const third = await s.get(),
      c = third.runs[0].design;
    assert.equal(c.round, 2);
    assert.equal((await s.send(id, { action: 'auto', batch: b.batch })).status, 409);
    assert.equal((await s.send(id, { action: 'regenerate', batch: c.batch })).status, 409);
    assert.equal((await s.send(id, { action: 'skip', batch: c.batch })).status, 202);
    await s.wait(third.lastSeq);
    assert.deepEqual([draws, s.builds, s.inputs[0].reference], [7, 1, undefined]);
  },
);

test('earlier design batches remain private, view-only references after regeneration and restart', opts, async (t) => {
  const black = await sharp({ create: { height: 10, width: 10, channels: 3, background: 'black' } })
    .webp()
    .toBuffer();
  let draws = 0;
  const s = await setup(t, async () => ({ bytes: draws++ < 3 ? white : black }));
  const id = await s.create();
  await s.wait();
  const first = await s.get();
  const old = first.runs[0].design;
  assert.deepEqual(first.runs[0].previousDesigns, []);
  assert.equal((await s.send(id, { action: 'regenerate', batch: old.batch })).status, 202);
  await s.wait(first.lastSeq);
  const second = await s.get();
  const current = second.runs[0].design;
  assert.deepEqual(second.runs[0].previousDesigns, [old]);
  const archived = old.options[0];
  const latest = current.options[0];
  assert.notEqual(archived.digest, latest.digest);
  for (const batch of [old.batch, current.batch]) {
    assert.equal((await s.send(id, { action: 'select', batch, optionId: archived.id })).status, 409);
  }
  assert.equal((await s.send(id, { action: 'skip', batch: current.batch })).status, 202);
  await s.wait(second.lastSeq);
  for (const { digest } of [archived, latest]) {
    await assert.rejects(
      s.inputs[0].compile({
        files: { 'src/App.tsx': '<img src="proof-image:' + digest + '" />' },
        signal: new AbortController().signal,
      }),
      { code: 'invalid_source' },
    );
  }
  await s.restart();
  const saved = (await s.get()).runs[0];
  assert.deepEqual(saved.previousDesigns, [old]);
  assert.equal(saved.design.status, 'skipped');
  assert.deepEqual(saved.images, []);
  const other = await s.make();
  for (const [option, expected] of [[archived, white], [latest, black]] as const) {
    const path = '/images/' + option.digest;
    const image = await s.request(s.base + path, s.owner.token);
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), expected);
    assert.equal((await s.request(s.base + path, other.token)).status, 404);
    assert.equal((await s.request('/projects/' + other.projectId + path, other.token)).status, 404);
  }
});

test('project and build bound selection tokens resolve labels privately and reject expired or forged references', async () => {
  const files = await coffeeFiles();
  const targets = sourceTargets(files);
  assert.equal(targets.find((x) => x.label === item.name)?.instance, item.id);
  const frames = inspectFrames(),
    frame = frames.issue('a', 'b', 'c', files);
  const html = frames.preview(frame.ticket, 'http://127.0.0.1:4617')!.wrap('<html><head></head></html>');
  assert(!html.includes('src/App.tsx'));
  const target = JSON.parse(html.match(/\[\{"label":.+?\}\]/)![0]).find(
    (x: { label: string; image: boolean }) => x.label === item.name && !x.image,
  );
  const choice = { ticket: frame.ticket, token: target.token, scope: 'one' as const };
  const m = frames.resolve('a', 'b', choice);
  assert.equal(m.location?.instance, 'oat');
  assert.match(withSelection('把这个调到 25 元', m), /燕麦拿铁调到 25 元/);
  assert.throws(() => frames.resolve('a', 'b', { ...choice, replaceImage: true }));
  assert.throws(() => frames.resolve('other', 'b', choice));
  assert.throws(() => frames.resolve('a', 'v2', choice));
  assert.throws(() => frames.resolve('a', 'b', { ...choice, token: 'made-up' }));
  const short = inspectFrames(0),
    expired = short.issue('a', 'b', 'c', files);
  assert.equal(short.preview(expired.ticket, 'any'), undefined);
});

test('single-image substitution is immutable, instance-specific and refuses shared handles', () => {
  const file = 'src/App.tsx',
    original = 'proof-image:' + 'a'.repeat(64),
    next = 'proof-image:' + 'b'.repeat(64);
  const source = 'const drinks=[{id:"oat",name:"燕麦拿铁",image:"' + original + '",price:25}]';
  const files = { [file]: source, 'src/card.css': 'img{width:80px}' };
  const selected = sourceTargets(files).find((t) => t.image && t.label === '燕麦拿铁')!;
  assert.equal(selected.instance, 'oat');
  assert.deepEqual(replaceSingleAsset(files, selected, next), {
    ...files,
    [file]: source.replace(original, next),
  });
  assert.equal(files[file], source);
  assert.equal(replaceSingleAsset({ ...files, 'src/shared.ts': original }, selected, next), undefined);
  assert.equal(replaceSingleAsset(files, { ...selected, instance: undefined }, next), undefined);
  assert.equal(replaceSingleAsset(files, selected, 'https://example.com/image'), undefined);
});

test('plain generation skips image requests and direction selection', opts, async (t) => {
  let calls = 0;
  const s = await setup(t, async () => {
    calls++;
    return { bytes: white };
  });
  const response = await s.request(s.base + '/runs', s.owner.token, {
    prompt: '做一个点单页',
    baseBuildId: null,
    design: false,
    assets: false,
  });
  assert.equal(response.status, 202);
  await s.wait();
  assert.deepEqual([s.builds, s.plans, calls], [1, 1, 0]);
});
