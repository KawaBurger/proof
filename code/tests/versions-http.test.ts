import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freeze } from '../server/acceptance/checks.js';
import type { Generator } from '../server/agent/generate.js';
import type { readProject } from '../server/db/index.js';
import { fixture, readStream, studio } from './studio.js';

const opts = { skip: !process.env.DATABASE_URL };
const source = (n: number) => 'export default () => <main>第 ' + n + ' 稿</main>';
const html = (n: number) => '<!doctype html><main>第 ' + n + ' 稿</main>';
type Project = Awaited<ReturnType<typeof readProject>> & { publicationUrl: string | null };

test(
  'publication serves only the chosen static artifact, survives restart and permanently revokes old links',
  opts,
  async (t) => {
    const calls: Parameters<Generator>[0][] = [];
    const checks = freeze([{ action: '查看标题', target: '页面', comparison: 'text', expected: '稿' }]);
    const s = await studio(
      t,
      async () => fixture(html(calls.length)),
      async (req) => {
        calls.push(req);
        const files = { 'src/App.tsx': source(calls.length) };
        return { files, output: await req.compile({ files, signal: req.signal }), summary: '已修改标题。' };
      },
      {
        ready: async () => true,
        plan: async () => ({ kind: 'checks', checks }),
        decide: async () => ({ action: { kind: 'observe' }, more: false }),
        open: async (page) => {
          const observation = { text: page, controls: [] };
          return {
            observe: async () => observation,
            act: async () => ({
              observation,
              atMs: 100,
              screenshot: Buffer.from('89504e470d0a1a0a01', 'hex'),
            }),
            finish: async () => ({ video: Buffer.from('1a45dfa301', 'hex'), durationMs: 500 }),
            close: async () => {},
          };
        },
      },
    );
    const { base, owner, request } = s;
    const read = async (): Promise<Project> => s.get();
    const make = async (prompt: string, baseBuildId: string | null, fromVersionId?: string) => {
      const after = (await read()).lastSeq;
      const submitted = await request(base + '/runs', owner.token, { prompt, baseBuildId, fromVersionId });
      assert.equal(submitted.status, 202);
      const events = await readStream(await s.stream({ after }), owner.token);
      assert.equal(events.at(-1)?.type, 'run.succeeded');
      const result = (await read()).versions.at(-1);
      assert(result);
      return result;
    };
    const first = await make('私人原始需求', null);
    const second = await make('二次修改', first.buildId);
    const publishPath = base + '/versions/' + second.id + '/publish';
    const restorePath = base + '/versions/' + first.id + '/restore';
    const other = await s.make();
    assert.equal((await request(publishPath, undefined, {})).status, 404);
    assert.equal((await request(publishPath, other.token, {})).status, 404);
    assert.equal(
      (await request('/projects/' + other.projectId + '/versions/' + first.id + '/publish', other.token, {}))
        .status,
      404,
    );
    assert.equal((await request(publishPath, owner.token, { versionId: first.id })).status, 400);
    assert.equal((await request(restorePath, owner.token, {})).status, 400);
    assert.equal((await request(restorePath, owner.token, { expectedHeadId: first.id })).status, 409);
    assert.equal(
      (
        await request(base + '/runs', owner.token, {
          prompt: '错配',
          baseBuildId: second.buildId,
          fromVersionId: first.id,
        })
      ).status,
      409,
    );
    const publish = await request(publishPath, owner.token, {});
    assert.equal(publish.status, 200);
    const live = await publish.json();
    assert.equal(live.publishedVersionId, second.id);
    assert.notEqual(new URL(live.url).origin, s.url);
    assert.equal(new URL(live.url).pathname, '/app/' + live.publicationKey);
    assert.equal((await read()).publicationUrl, live.url);
    const page = await fetch(live.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type')!, /^text\/html/);
    assert.match(page.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    assert.match(page.headers.get('content-security-policy')!, /connect-src 'none'/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(await page.text(), html(2));
    assert.equal((await fetch(new URL('/api/projects/' + owner.projectId, live.url))).status, 404);
    const fork = await make('只改第一稿的标题', first.buildId, first.id);
    assert.equal(fork.sourceVersionId, first.id);
    assert.equal(calls[2].initial['src/App.tsx'], source(1));
    assert.deepEqual(calls[2].history, ['私人原始需求']);
    assert.equal(await (await fetch(live.url)).text(), html(2));
    const restored = await request(restorePath, owner.token, { expectedHeadId: fork.id });
    assert.equal(restored.status, 200);
    const version = await restored.json();
    assert.equal(version.number, 4);
    assert.equal(version.restored, true);
    assert.equal(version.buildId, first.buildId);
    assert.equal(calls.length, 3);
    await s.restart();
    const state = await read();
    assert.equal(state.currentVersionId, version.id);
    assert.equal(state.workingBuildId, first.buildId);
    assert.equal(state.publishedVersionId, second.id);
    assert.equal(state.publicationKey, live.publicationKey);
    assert(state.publicationUrl);
    assert.equal(await (await fetch(state.publicationUrl)).text(), html(2));
    const republished = await request(base + '/versions/' + version.id + '/publish', owner.token, {});
    assert.equal((await republished.json()).url, state.publicationUrl);
    assert.equal(await (await fetch(state.publicationUrl)).text(), html(1));
    assert.equal((await request(base + '/unpublish', other.token, {})).status, 404);
    const revoked = await request(base + '/unpublish', owner.token, {});
    assert.equal(revoked.status, 200);
    assert.deepEqual(await revoked.json(), { publishedVersionId: null, publicationKey: null, url: null });
    assert.equal((await read()).publicationUrl, null);
    assert.equal((await fetch(state.publicationUrl)).status, 404);
    const replacement = await request(publishPath, owner.token, {});
    assert.notEqual((await replacement.json()).url, state.publicationUrl);
    assert.equal((await fetch(state.publicationUrl)).status, 404);
    assert.equal(calls.length, 3);
  },
);
