import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Pool } from 'pg';
import sharp from 'sharp';
import { budgetStatus, withRunBudget } from '../server/budget.js';
import { loadConfig, type QwenRegion } from '../server/config.js';
import { startStudio } from '../server/http.js';
import {
  addCandidate,
  cancelRun,
  completeReview,
  createProject,
  freezeChecks,
  migrate,
  readProject,
  readRunContext,
  recordAttempt,
  startRun,
} from '../server/db/index.js';
import { ImageProviderError, type PixabayCandidate } from '../server/images/providers.js';
import { adapters, mediaJob, type MediaApi } from '../server/images/service.js';
import { hash, imageStore, materialize, owns, resumeDesign, type Meta } from '../server/images/store.js';
import { isolatedPool } from './isolated-db.js';

const connectionString = process.env.DATABASE_URL;
const opts = { skip: !connectionString && 'Set DATABASE_URL to run PostgreSQL integration tests' };
const photos = await Promise.all(
  ['red', 'green', 'blue', 'orange'].map((background) =>
    sharp({ create: { width: 24, height: 16, channels: 3, background } })
      .webp()
      .toBuffer(),
  ),
);
const candidate: PixabayCandidate = {
  id: 123,
  tags: 'coffee, cup',
  author: 'test photographer',
  width: 900,
  height: 600,
  downloadUrl: 'https://pixabay.com/get/private-token_1280.jpg',
  pageUrl: 'https://pixabay.com/photos/coffee-cup-123/',
  license: 'Pixabay Content License',
  licenseUrl: 'https://pixabay.com/service/license-summary/',
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'proof-image-tools-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schema = 'image_tools_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString, max: 1 });
  let pool: Pool | undefined;
  t.after(async () => {
    try {
      await pool?.end();
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  pool = await isolatedPool(connectionString, schema);
  await migrate(pool);
  const owner = await createProject(pool, '点单');
  const other = await createProject(pool, '另一个项目');
  const store = imageStore(root);
  const db = pool;
  const start = (metadata: Meta, project = owner) =>
    startRun(db, { ...project, prompt: '修改咖啡插图', metadata });
  const state = async (id: string) => (await readRunContext(db, id)).metadata;
  async function job(id: string, api: MediaApi, qwenRegion?: QwenRegion) {
    const { projectId, prompt, metadata } = await readRunContext(db, id);
    const media = mediaJob({
      id,
      projectId,
      prompt,
      meta: metadata,
      pool: db,
      store,
      api,
      qwenRegion,
      signal: new AbortController().signal,
      usage: async () => {},
      progress: async () => {},
    });
    const invoke = async (name: string, args: object) => {
      const tool = media.tools.find((tool) => tool.name === name);
      assert.ok(tool, 'missing tool ' + name);
      const { content } = await tool.execute('test', args);
      const result = content[0];
      assert.equal(result.type, 'text');
      return JSON.parse(result.text);
    };
    return {
      ...media,
      invoke,
      draw: (title: string) => invoke('generate_image', { title, description: title + '，手绘风格' }),
    };
  }
  return { pool, owner, other, store, start, job, state, root };
}

test('health exposes only the configured image price when drawing is enabled', opts, async (t) => {
  const { pool, root } = await fixture(t);
  for (const region of ['beijing', 'singapore', undefined]) {
    const config = { ...loadConfig({ PROOF_QWEN_REGION: region }), apiPort: 0, previewPort: 0, storeRoot: root };
    const media = adapters(undefined, region && 'mock-credential');
    const server = await startStudio(pool, config, undefined, undefined, undefined, media);
    try {
      const health = await (await fetch(server.url + '/api/health')).json();
      assert.equal(health.images, !!region);
      assert.equal(health.qwenImageMicro, region === 'singapore' ? 113_362 : region ? 100_000 : undefined);
      assert.doesNotMatch(JSON.stringify(health), /mock-credential|dashscope/);
    } finally {
      await server.close();
    }
  }
});

test('Singapore reserves and settles the full price for two design rounds and three assets', opts, async (t) => {
  const f = await fixture(t);
  const { id } = await f.start({ wantDesign: true, assets: true });
  const media = adapters(undefined, 'mock-credential');
  const held: number[] = [];
  const calls = t.mock.method(globalThis, 'fetch', async () => {
    held.push((await budgetStatus(f.pool)).heldMicro);
    const image = 'data:image/webp;base64,' + photos[held.length % 4].toString('base64');
    return Response.json({ output: { choices: [{ message: { content: [{ image }] } }] } });
  });
  await withRunBudget(f.pool, id, async () => {
    for (const action of ['regenerate', 'auto'] as const) {
      const job = await f.job(id, media, 'singapore');
      assert.equal(await job.design([]), true);
      const { runs } = await readProject(f.pool, f.owner.projectId, f.owner.token);
      const design = runs[0].design!;
      assert.deepEqual(design.options.map((o) => o.status), ['ready', 'ready', 'ready']);
      await resumeDesign(f.pool, f.owner.projectId, f.owner.token, id, { batch: design.batch, action });
    }
    const job = await f.job(id, media, 'singapore');
    // 11 fen remaining would have passed if the reservation had been rounded down.
    await f.pool.query('UPDATE proof_controls SET run_limit_fen=79');
    assert.ok((await job.draw('被预算拦截')).error);
    assert.equal(calls.mock.callCount(), 6);
    await f.pool.query('UPDATE proof_controls SET run_limit_fen=200');
    for (const title of ['美式', '拿铁', '可可']) assert.ok((await job.draw(title)).src);
    assert.ok((await job.draw('第四张')).error);
  });
  assert.deepEqual(held, Array(9).fill(113_362));
  for (const call of calls.mock.calls)
    assert.equal(call.arguments[0], 'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation');
  const status = await budgetStatus(f.pool);
  assert.equal(status.totalUsedMicro, 1_020_258);
  assert.equal(status.heldMicro, 0);
  const jobs = Object.values((await f.state(id)).requests!);
  assert.equal(jobs.filter((j) => j.state === 'completed' && j.micro === 113_362 && j.fen === 11.3362).length, 9);
  assert.ok(jobs.some((j) => j.state === 'rejected' && j.micro === 0 && j.fen === 0));
});

test(
  'concurrent and resumed asset requests share a paid slot and a hard three-image budget',
  opts,
  async (t) => {
    const f = await fixture(t);
    const { id } = await f.start({ assets: true });
    let calls = 0;
    const api: MediaApi = { draw: async () => ({ bytes: photos[calls++], requestId: 'mock-' + calls }) };
    const a = await f.job(id, api);
    const b = await f.job(id, api);
    assert.deepEqual(
      a.tools.map((tool) => tool.name),
      ['generate_image'],
    );
    await assert.rejects(a.draw('https://attacker.invalid'));
    assert.equal(calls, 0);
    const duplicates = await Promise.all([a.draw('拿铁'), b.draw('拿铁')]);
    const src = 'proof-image:' + hash(photos[0]);
    assert.ok(duplicates.some((item) => item.src === src));
    assert.equal((await (await f.job(id, api)).draw('拿铁')).src, src);
    assert.equal(calls, 1);
    const more = await Promise.all(['美式', '抹茶', '可可', '橙汁'].map(a.draw));
    assert.equal(more.filter((item) => item.src).length, 2);
    assert.equal(more.filter((item) => item.error).length, 2);
    assert.equal(calls, 3);
    const meta = await f.state(id);
    assert.equal(meta.images?.length, 3);
    const billed = Object.values(meta.requests!);
    assert.equal(billed.length, 3);
    assert.equal(
      billed.reduce((sum, item) => sum + item.fen, 0),
      30,
    );
    assert.ok(billed.every((item) => item.state === 'completed' && item.requestId && item.tries === 1));
  },
);

test('an unknown paid outcome stays reserved, a definite refusal allows one retry', opts, async (t) => {
  const f = await fixture(t);
  const { id } = await f.start({ assets: true });
  let calls = 0;
  const api: MediaApi = {
    async draw() {
      calls++;
      if (calls === 1) throw new Error('transport failed after send');
      throw new ImageProviderError('refused', true);
    },
  };
  for (const title of ['拿铁', '拿铁', '抹茶', '抹茶', '抹茶']) {
    const resumed = await f.job(id, api);
    assert.ok((await resumed.draw(title)).error);
  }
  assert.equal(calls, 3);
  const jobs = Object.values((await f.state(id)).requests!);
  assert.equal(jobs.length, 2);
  assert.ok(jobs.some((job) => job.state === 'unknown' && job.tries === 1 && job.fen === 10));
  assert.ok(jobs.some((job) => job.state === 'rejected' && job.tries === 2 && job.fen === 0));
});

test(
  'search exposes only opaque choices, imports keep credits, and stale candidate IDs fail closed',
  opts,
  async (t) => {
    const f = await fixture(t);
    const { id } = await f.start({ search: true });
    let searches = 0;
    let downloads = 0;
    const api: MediaApi = {
      async search(query) {
        searches++;
        assert.equal(query, 'coffee');
        return [candidate];
      },
      async download(selected) {
        downloads++;
        assert.deepEqual(selected, candidate);
        return { bytes: photos[0] };
      },
      async draw() {
        throw new Error('search-only jobs must never generate');
      },
    };
    const job = await f.job(id, api);
    assert.deepEqual(job.tools.map((tool) => tool.name).sort(), ['import_image', 'search_images']);
    const find = () => job.invoke('search_images', { query: 'coffee' });
    const choices = await find();
    assert.equal(choices.length, 1);
    const [{ ref, tags, author }] = choices;
    assert.equal(choices[0].source, 'Pixabay');
    assert.equal(tags, candidate.tags);
    assert.equal(author, candidate.author);
    assert.doesNotMatch(JSON.stringify(choices), /https?:|private-token/);
    assert.equal(downloads, 0);
    await assert.rejects(job.invoke('import_image', { ref: randomUUID() }));
    await assert.rejects(job.invoke('import_image', { ref: candidate.downloadUrl }));
    assert.equal(downloads, 0);
    const imported = await job.invoke('import_image', { ref });
    const digest = hash(photos[0]);
    assert.equal(imported.src, 'proof-image:' + digest);
    assert.equal(downloads, 1);
    const meta = await f.state(id);
    assert.equal(meta.requests, undefined);
    assert.deepEqual(meta.images, [
      {
        source: 'pixabay',
        title: tags,
        digest,
        author,
        url: candidate.pageUrl,
        license: candidate.license,
        licenseUrl: candidate.licenseUrl,
      },
    ]);
    const publicState = await readProject(f.pool, f.owner.projectId, f.owner.token);
    assert.doesNotMatch(JSON.stringify(publicState), /private-token/);
    await find();
    await find();
    await assert.rejects(find());
    assert.equal(searches, 3);
    await cancelRun(f.pool, f.owner.projectId, f.owner.token, id);
    await assert.rejects(job.invoke('import_image', { ref }));
    const next = await f.start({ search: true }, f.other);
    const fresh = await f.job(next.id, api);
    await assert.rejects(fresh.invoke('import_image', { ref }));
    await assert.rejects(fresh.invoke('search_images', { query: 'https://attacker.invalid' }));
    assert.equal(downloads, 1);
    assert.equal(searches, 3);
  },
);

test(
  'a full set of imported photos blocks additional downloads and paid generation before dispatch',
  opts,
  async (t) => {
    const f = await fixture(t);
    const { id } = await f.start({ assets: true, search: true });
    let downloads = 0;
    let charges = 0;
    const job = await f.job(id, {
      async search() {
        return photos.map((_, i) => ({ ...candidate, id: candidate.id + i }));
      },
      async download(selected) {
        downloads++;
        return { bytes: photos[selected.id - candidate.id] };
      },
      async draw() {
        charges++;
        return { bytes: photos[3] };
      },
    });
    const choices = await job.invoke('search_images', { query: 'coffee' });
    for (const { ref } of choices.slice(0, 3)) {
      assert.ok((await job.invoke('import_image', { ref })).src);
    }
    await assert.rejects(job.invoke('import_image', { ref: choices[3].ref }));
    assert.ok((await job.draw('插图')).error);
    assert.equal(downloads, 3);
    assert.equal(charges, 0);
    assert.equal((await f.state(id)).images?.length, 3);
  },
);

function htmlWith(digest: string) {
  const html = '<!doctype html><img src="proof-image:' + digest + '">';
  return { html, digest: hash(html) };
}

test(
  'offline builds embed only project assets, never design mockups or another project’s bytes',
  opts,
  async (t) => {
    const f = await fixture(t);
    const mockup = await f.store.save(photos[1]);
    const { id } = await f.start({
      assets: true,
      design: {
        status: 'selected',
        batch: randomUUID(),
        round: 1,
        chosen: 'one',
        options: [{ id: 'one', title: '大图', description: '大图布局', status: 'ready', digest: mockup }],
      },
    });
    let calls = 0;
    const job = await f.job(id, {
      draw: async () => {
        calls++;
        return { bytes: photos[0] };
      },
    });
    const { src } = await job.draw('拿铁');
    assert.equal(src, 'proof-image:' + hash(photos[0]));
    const render = (digest: string, projectId = f.owner.projectId) =>
      materialize(htmlWith(digest), f.pool, projectId, f.store);
    const image = hash(photos[0]);
    const output = await render(image);
    assert.equal(
      output.html,
      '<!doctype html><img src="data:image/webp;base64,' + photos[0].toString('base64') + '">',
    );
    assert.equal(output.digest, hash(output.html));
    assert.deepEqual(await render(image), output);
    assert.equal(calls, 1);
    assert.equal(await owns(f.pool, f.owner.projectId, mockup), true);
    await Promise.all(
      [render(mockup), render(image, f.other.projectId), render('bad'), render(hash('missing'))].map(
        (blocked) => assert.rejects(blocked, { code: 'invalid_source' }),
      ),
    );
  },
);

// Use the same accepted-version path as production, with synthetic evidence.
async function accept(pool: Pool, id: string, digest: string) {
  const check = {
    id: 'c1',
    action: '查看标题',
    target: '标题',
    expected: '拿铁',
    comparison: 'text' as const,
  };
  await freezeChecks(pool, id, [check]);
  const build = await addCandidate(pool, id, {
    summary: '试用',
    digest,
    snapshotDigest: hash('source' + id),
  });
  await recordAttempt(pool, id, {
    buildId: build.id,
    digest,
    video: hash('video'),
    durationMs: 1000,
    status: 'passed',
    note: '',
    steps: [
      {
        checkId: check.id,
        action: check.action,
        expected: check.expected,
        actual: check.expected,
        atMs: 100,
        status: 'passed',
        screenshot: hash('screen'),
      },
    ],
  });
  assert.ok(await completeReview(pool, id, build.id, '检查通过'));
  return build;
}

test(
  'editing an older version uses its original picture exactly once and preserves the newer version',
  opts,
  async (t) => {
    const f = await fixture(t);
    const original = await f.start({ assets: true });
    const first = await f.job(original.id, { draw: async () => ({ bytes: photos[0] }) });
    await first.draw('拿铁');
    const oldImage = hash(photos[0]);
    const oldPage = await materialize(htmlWith(oldImage), f.pool, f.owner.projectId, f.store);
    const oldBuild = await accept(f.pool, original.id, oldPage.digest);
    const next = await f.start({ assets: true });
    const newer = await f.job(next.id, { draw: async () => ({ bytes: photos[1] }) });
    await newer.draw('拿铁');
    await accept(f.pool, next.id, hash('newer page'));
    const read = () => readProject(f.pool, f.owner.projectId, f.owner.token);
    const before = await read();
    assert.equal(before.versions.length, 2);
    const metadata: Meta = {
      selection: { label: '拿铁', scope: 'one', replaceImage: true },
      location: { file: 'src/App.tsx', line: 8, asset: oldImage },
      assets: true,
      search: true,
    };
    const fork = await startRun(f.pool, {
      ...f.owner,
      fromVersionId: before.versions[0].id,
      baseBuildId: oldBuild.id,
      prompt: '只把拿铁换成冰拿铁',
      metadata,
    });
    const references: (Buffer | undefined)[] = [];
    const api: MediaApi = {
      async draw(_prompt, _ratio, _signal, reference) {
        references.push(reference);
        return { bytes: photos[2], requestId: 'mock-replacement' };
      },
    };
    const edit = await f.job(fork.id, api);
    assert.equal(edit.tools.length, 0);
    const replacement = await edit.replacement();
    assert.equal(replacement, 'proof-image:' + hash(photos[2]));
    assert.equal(await (await f.job(fork.id, api)).replacement(), replacement);
    assert.deepEqual(references, [photos[0]]);
    assert.equal((await f.state(fork.id)).images?.length, 1);
    assert.deepEqual(await materialize(htmlWith(oldImage), f.pool, f.owner.projectId, f.store), oldPage);
    assert.deepEqual((await read()).versions, before.versions);
    await cancelRun(f.pool, f.owner.projectId, f.owner.token, fork.id);
    const unauthorized = await f.start(metadata, f.other);
    await assert.rejects((await f.job(unauthorized.id, api)).replacement(), { statusCode: 409 });
    assert.equal(references.length, 1);
  },
);

test(
  'a late image response cannot attach an asset to a cancelled run or the next project',
  opts,
  async (t) => {
    const f = await fixture(t);
    const run = await f.start({ assets: true });
    let calls = 0;
    const media = await f.job(run.id, {
      async draw() {
        calls++;
        await cancelRun(f.pool, f.owner.projectId, f.owner.token, run.id);
        await f.start({}, f.other);
        return { bytes: photos[0] };
      },
    });
    assert.ok((await media.draw('迟到的插图')).error);
    assert.ok((await media.draw('迟到的插图')).error);
    assert.equal(calls, 1);
    for (const { projectId } of [f.owner, f.other]) {
      assert.equal(await owns(f.pool, projectId, hash(photos[0]), true), false);
    }
  },
);

test('a product illustration does not inherit the page mockup layout or other products', opts, async (t) => {
  const f = await fixture(t);
  const { id } = await f.start({
    assets: true,
    design: {
      batch: randomUUID(),
      round: 1,
      status: 'selected',
      chosen: 'shop',
      options: [
        {
          id: 'shop',
          title: '水彩咖啡摊',
          description: '三列购物车和冰美式、抹茶拿铁的价目表',
          status: 'ready',
        },
      ],
    },
  });
  const prompts: string[] = [];
  const task = await f.job(id, {
    draw: async (prompt, ratio) => {
      prompts.push(prompt);
      assert.equal(ratio, '1:1');
      return { bytes: photos[0] };
    },
  });
  assert.match(task.instructions, /三列购物车/);
  assert.ok((await task.draw('燕麦拿铁')).src);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /燕麦拿铁/);
  assert.doesNotMatch(prompts[0], /三列购物车|冰美式|抹茶拿铁/);
});

test('redraw failure and unknown billing preserve the original verified gallery', opts, async (t) => {
  const f = await fixture(t);
  const original = await f.start({ assets: true });
  const first = await f.job(original.id, { draw: async () => ({ bytes: photos[0] }) });
  await first.draw('拿铁');
  const originalDigest = hash(photos[0]);
  const oldPage = await materialize(htmlWith(originalDigest), f.pool, f.owner.projectId, f.store);
  await accept(f.pool, original.id, oldPage.digest);
  const before = await readProject(f.pool, f.owner.projectId, f.owner.token);
  for (const confirmed of [true, false]) {
    const { id } = await f.start({
      selection: { label: '拿铁', scope: 'one', replaceImage: true },
      location: { file: 'src/App.tsx', line: 2, instance: 'coffee', asset: originalDigest },
    });
    let calls = 0;
    const task = await f.job(id, {
      draw: async () => {
        calls++;
        throw new ImageProviderError('failed', confirmed);
      },
    });
    await assert.rejects(task.replacement(), /原图未变/);
    if (!confirmed) await assert.rejects(task.replacement(), /原图未变/);
    assert.equal(calls, 1);
    assert.equal((await f.state(id)).images, undefined);
    assert.deepEqual(
      await materialize(htmlWith(originalDigest), f.pool, f.owner.projectId, f.store),
      oldPage,
    );
    assert.deepEqual((await readProject(f.pool, f.owner.projectId, f.owner.token)).versions, before.versions);
    await cancelRun(f.pool, f.owner.projectId, f.owner.token, id);
  }
});
