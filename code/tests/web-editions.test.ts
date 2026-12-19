import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { publish, restoreVersion, unpublish, type Project, type Version } from '../web/client.js';
import { designFor, screenshotFor } from '../web/design.js';
import { editionState, History, VersionBar } from '../web/editions.js';
import type { Build, Job } from '../web/review.js';

const createdAt = '2026-01-01T12:00:00Z';
const access = { projectId: 'project', token: 'private-ticket', name: '咖啡' };
const builds: Build[] = [1, 2, 3, 4].map((i) => ({
  id: 'b' + i,
  version: i,
  runId: 'job' + i,
  digest: String(i).repeat(64),
  createdAt,
  snapshotId: 'source' + i,
}));
const versions: Version[] = builds.map((b, i) => ({
  id: 'v' + b.version,
  number: b.version!,
  sourceVersionId: i ? 'v' + i : null,
  buildId: b.id,
  restored: false,
  createdAt,
}));
const runs: Job[] = builds.map((b, i) => ({
  id: b.runId,
  status: 'succeeded',
  createdAt,
  finishedAt: createdAt,
  checks: [],
  attempts: [],
  projectId: access.projectId,
  error: null,
  question: null,
  baseBuildId: i ? builds[i - 1].id : null,
  usage: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
}));
const project: Project = {
  project: { id: access.projectId, name: access.name, createdAt },
  runs,
  builds,
  versions,
  lastSeq: 0,
  messages: [],
  currentVersionId: 'v4',
  workingBuildId: 'b4',
  publishedVersionId: 'v3',
  publicationKey: 'link',
  publicationUrl: 'https://preview.example.test/app/link',
};
test('the selected, current, original and published versions stay distinct after a restore', () => {
  const prior = editionState(project, { build: builds[1], versionId: 'v2' });
  assert.equal(prior.history, true);
  assert.equal(prior.editable, true);
  assert.equal(prior.head?.number, 4);
  assert.equal(prior.version?.number, 2);
  assert.equal(prior.online?.number, 3);
  assert.equal(prior.source?.number, 1);
  const restored = {
    ...project,
    versions: [...versions, { ...versions[1], id: 'v5', number: 5, sourceVersionId: 'v2', restored: true }],
    currentVersionId: 'v5',
    workingBuildId: 'b2',
  };
  const state = editionState(restored);
  assert.equal(state.history, false);
  assert.equal(state.version?.number, 5);
  assert.equal(state.latest?.id, 'b2');
  assert.equal(state.selected?.version, 2);
  assert.equal(state.online?.number, 3);
  const history = renderToStaticMarkup(
    createElement(History, { data: restored, editions: state, select: () => {} }),
  );
  assert.match(history, /value="v5" selected="">V5 · 当前 · 恢复/);
  assert.match(history, /value="v4">V4/);
  assert.match(history, /value="v3">V3 · 线上/);
  assert.match(history, /value="v2">V2/);
  const bar = renderToStaticMarkup(
    createElement(VersionBar, {
      data: restored,
      editions: state,
      locked: false,
      change: () => {},
    }),
  );
  for (const label of ['查看 V5', '恢复自 V2', '当前 V5', '线上 V3', '发布 V5'])
    assert.ok(bar.includes(label));
  assert.doesNotMatch(bar, /private-ticket/);
  const original = editionState(restored, { build: builds[1], versionId: 'v2' });
  assert.equal(original.history, true);
  assert.equal(original.version?.number, 2);
});
test('the working draft, previous failed branch and a pinned pre-repair preview cannot swap roles', () => {
  const draft = { ...builds[3], id: 'draft', runId: 'draft-job', version: null };
  const branch = { ...draft, id: 'branch', runId: 'other-job' };
  const data = { ...project, builds: [...builds, draft, branch], workingBuildId: draft.id };
  const state = editionState(data);
  assert.equal(state.selected?.id, 'draft');
  assert.equal(state.version, undefined);
  assert.equal(state.head?.id, 'v4');
  assert.equal(state.editable, true);
  assert.equal(editionState(data, { build: branch }).editable, false);
  const pinned = editionState(project, { build: { ...builds[3], id: 'first', version: null } });
  assert.equal(pinned.replaced, true);
  assert.equal(pinned.editable, false);
  assert.equal(pinned.version, undefined);
  assert.equal(pinned.selected?.id, 'first');
  const running = { ...runs[3], id: branch.runId, status: 'running' as const };
  assert.equal(editionState({ ...data, runs: [...runs, running] }).selected?.id, branch.id);
});
test('design comparisons follow the selected branch and require matching evidence, even on a restored build', () => {
  const design = (digest: string) => ({
    batch: 'batch',
    round: 1,
    status: 'selected' as const,
    chosen: 'x',
    options: [{ id: 'x', title: '插画', description: '配图', status: 'ready' as const, digest }],
  });
  const jobs: Job[] = [
    { ...runs[0], design: design('design-1') },
    runs[1],
    { ...runs[2], design: design('other-branch') },
    {
      ...runs[3],
      baseBuildId: builds[1].id,
      attempts: [
        {
          buildId: builds[3].id,
          digest: builds[3].digest,
          status: 'passed',
          durationMs: 500,
          video: null,
          note: '',
          steps: [
            {
              action: '加一杯',
              actual: '26',
              expected: '26',
              checkId: 'c1',
              status: 'passed',
              screenshot: 'still',
              atMs: 100,
            },
          ],
        },
      ],
    },
  ];
  assert.equal(designFor({ ...project, runs: jobs }, builds[3])?.digest, 'design-1');
  assert.equal(designFor({ ...project, runs: jobs }, builds[2])?.digest, 'other-branch');
  assert.equal(screenshotFor(jobs[3], builds[3])?.digest, 'still');
  assert.equal(screenshotFor(jobs[3], { ...builds[3], digest: 'changed' }), undefined);
  assert.equal(screenshotFor(jobs[3], builds[2]), undefined);
});
test('version commands use the chosen version identifier and preserve the expected working head', async (t) => {
  const calls: [string, unknown][] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + access.token);
    assert.equal(init.method, 'POST');
    calls.push([path, JSON.parse(String(init.body))]);
    return Response.json({});
  });
  await restoreVersion(access, 'v2', 'v4');
  await publish(access, 'v5');
  await unpublish(access);
  assert.deepEqual(calls, [
    ['/api/projects/project/versions/v2/restore', { expectedHeadId: 'v4' }],
    ['/api/projects/project/versions/v5/publish', {}],
    ['/api/projects/project/unpublish', {}],
  ]);
});

test('an older edit previews its base until there is a new candidate, keeping the published pointer intact', () => {
  const editing: Job = {
    ...runs[3],
    id: 'branch-edit',
    status: 'running',
    baseBuildId: builds[1].id,
    baseVersionId: versions[1].id,
  };
  const data = { ...project, runs: [...runs, editing] };
  const preparing = editionState(data);
  assert.equal(preparing.version?.number, 2);
  assert.equal(preparing.head?.number, 4);
  assert.equal(preparing.online?.number, 3);
  const candidate = { ...builds[1], runId: editing.id, id: 'candidate', version: null };
  assert.equal(editionState({ ...data, builds: [...builds, candidate] }).selected?.id, 'candidate');
  const cancelled = editionState({ ...project, runs: [...runs, { ...editing, status: 'cancelled' }] });
  assert.equal(cancelled.version?.number, 4);
  assert.equal(cancelled.online?.number, 3);
});
