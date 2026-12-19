import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Attempt, Check, VisualReport } from '../server/acceptance/types.js';
import { answer, buildSample, evidence, runReview, type Project, type Design } from '../web/client.js';
import { Conversation } from '../web/workbench.js';
import { RunImages, screenshotFor } from '../web/design.js';
import {
  Checks,
  ReplayPanel,
  Ticket,
  clock,
  jobStatus,
  reportFor,
  seekSeconds,
  statusFor,
  stepAt,
  workingReview,
  type Build,
  type Job,
  type ReviewControls,
} from '../web/review.js';

const access = { projectId: 'work', token: 'fake-project-ticket', name: '周末咖啡摊' };
const check: Check = {
  id: 'c1',
  action: '移除一杯冰美式',
  target: '应付',
  comparison: 'amount',
  expected: '26',
};
const build: Build = {
  id: 'after',
  digest: 'a'.repeat(64),
  runId: 'job',
  snapshotId: 'source',
  version: 1,
  createdAt: '2026-01-01',
};
const report: Attempt = {
  buildId: build.id,
  digest: build.digest,
  status: 'passed',
  steps: [
    {
      checkId: check.id,
      action: check.action,
      expected: check.expected,
      actual: '26',
      status: 'passed',
      atMs: 2400,
      screenshot: '3'.repeat(64),
    },
  ],
  video: '4'.repeat(64),
  durationMs: 3050,
  note: '已完成复验。',
};
const failure: Attempt = {
  ...report,
  buildId: 'before',
  digest: 'b'.repeat(64),
  status: 'failed',
  video: '5'.repeat(64),
  note: '应付金额不符。',
  steps: [{ ...report.steps[0], actual: '21', status: 'failed', screenshot: '6'.repeat(64) }],
};
const run: Job = {
  id: build.runId,
  projectId: access.projectId,
  status: 'succeeded',
  baseBuildId: null,
  question: null,
  error: null,
  createdAt: build.createdAt,
  finishedAt: build.createdAt,
  checks: [check],
  attempts: [failure, report],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, calls: 0 },
};
function ticket(job: Job, trial?: Build, review?: ReviewControls) {
  return renderToStaticMarkup(
    createElement(Ticket, {
      access,
      build: trial,
      number: 0,
      run: job,
      selected: true,
      select: () => {},
      watch: () => {},
      sample: false,
      review,
    }),
  );
}

test('only the accepted build, source run and exact digest can receive a pass stamp', () => {
  assert.equal(reportFor(run, build), report);
  assert.equal(statusFor(run, build), '已通过');
  assert.equal(
    statusFor(run, { ...build, id: failure.buildId, digest: failure.digest, version: null }),
    '未通过',
  );
  for (const other of [
    { ...build, id: 'unrelated' },
    { ...build, digest: failure.digest },
    { ...build, runId: 'another-job' },
  ]) {
    assert.equal(reportFor(run, other), undefined);
    assert.doesNotMatch(ticket(run, other), /已通过|回放验收/);
  }
  assert.equal(statusFor(run, { ...build, version: null }), '未验证');
  assert.equal(statusFor({ ...run, status: 'running', attempts: [failure] }, build), '验收中');
  const legacy = { ...run, checks: [], attempts: [] };
  assert.match(ticket(legacy, { ...build, version: null }), /尚未自动验收/);
  assert.equal(ticket(legacy), '');
});
test('incomplete media or partial checks never get an approved ticket', () => {
  for (const incomplete of [
    { ...report, video: null },
    { ...report, durationMs: 0 },
    { ...report, steps: [] },
    { ...report, steps: [{ ...report.steps[0], screenshot: null }] },
    { ...report, steps: [{ ...report.steps[0], expected: '21' }] },
  ]) {
    assert.equal(statusFor({ ...run, attempts: [incomplete] }, build), '未验证');
  }
  const incomplete: Attempt = {
    ...report,
    status: 'unverified',
    steps: [],
    video: null,
    durationMs: 0,
    note: '验收浏览器未就绪。',
  };
  const markup = ticket({ ...run, attempts: [incomplete] }, { ...build, version: null });
  assert.match(markup, /未验证/);
  assert.match(markup, /预期 ¥26/);
  assert.match(markup, /验收浏览器未就绪/);
  assert.doesNotMatch(markup, /已通过|回放验收/);
});
test('receipt shows the pre-repair amount, and the replay identifies a different active preview', () => {
  const markup = ticket(run, build);
  assert.match(markup, /V1 · 1 \/ 1 项通过/);
  assert.match(markup, /预期 ¥26 · 实测 ¥26 · 修复前 ¥21/);
  assert.match(markup, /00:02/);
  assert.match(markup, /查看修复前的记录/);
  const playback = renderToStaticMarkup(
    createElement(ReplayPanel, {
      access,
      run,
      report: failure,
      preview: build,
      replay: { runId: run.id, buildId: failure.buildId, digest: failure.digest, step: 0 },
      back: () => {},
      watch: () => {},
    }),
  );
  assert.match(playback, /首次验收 · 未通过/);
  assert.match(playback, /第 1 次复验 · 已通过/);
  assert.match(playback, /受测稿 bbbbbbbb/);
  assert.match(playback, /当前试用 aaaaaaaa/);
  assert.match(playback, /预期 ¥26 · 实测 ¥21/);
  assert.doesNotMatch(playback, /fake-project-ticket|实测 ¥26/);
});
test('frozen negative checks describe the absence of the expected text', () => {
  const html = renderToStaticMarkup(
    createElement(Checks, {
      active: true,
      checks: [{ ...check, comparison: 'absent', expected: '优惠已生效' }],
    }),
  );
  assert.match(html, /不再显示「优惠已生效」/);
});
test('functional AI decisions show the evidence link and explanation on a receipt and in replay', () => {
  const judgment = {
    reason: '点击后应付金额由 21 变为 26。',
    before: 'd'.repeat(64),
    after: 'e'.repeat(64),
  };
  const reviewed: Attempt = {
    ...report,
    steps: [{ ...report.steps[0], judgment }],
  };
  const job = { ...run, attempts: [failure, reviewed] };
  const replay = (attempt: Attempt) =>
    renderToStaticMarkup(
      createElement(ReplayPanel, {
        access,
        run: job,
        report: attempt,
        replay: { runId: job.id, buildId: attempt.buildId, digest: attempt.digest, step: 0 },
        back: () => {},
        watch: () => {},
      }),
    );
  for (const html of [ticket(job, build), replay(reviewed)]) {
    assert.match(html, /AI 判定 · 已通过/);
    assert.match(html, /操作前后对照/);
    assert.match(html, /点击后应付金额由 21 变为 26/);
    assert.match(html, /预期 ¥26 · 实测 ¥26 · 修复前 ¥21/);
    assert.doesNotMatch(html, /fake-project-ticket|d{64}|e{64}/);
  }
  for (const old of [ticket(run, build), replay(failure)]) assert.doesNotMatch(old, /AI 判定|操作前后对照/);
  const damaged = {
    ...reviewed,
    steps: [{ ...report.steps[0], judgment: { ...judgment, before: '/outside-image' } }],
  };
  const incomplete = { ...job, attempts: [damaged] };
  assert.equal(statusFor(incomplete, build), '未验证');
  assert.doesNotMatch(ticket(incomplete, build), /操作前后对照|outside-image/);
});
test('an inconclusive attempt distinguishes unread results from checks the browser never ran', () => {
  const checks: Check[] = [
    { ...check, action: '填写身高', target: '身高', expected: '170' },
    { ...check, id: 'c2', action: '填写体重', target: '体重', expected: '65' },
    { ...check, id: 'c3', action: '查看目标', target: '目标', comparison: 'text', expected: 'kcal' },
  ];
  const partial: Attempt = {
    ...report,
    status: 'unverified',
    steps: [
      {
        ...report.steps[0],
        action: '填写身高',
        expected: '170',
        actual: '未定位到身高',
        status: 'unverified',
      },
    ],
    note: '未能完成全部条件。',
  };
  const job = { ...run, checks, attempts: [partial] };
  const receipt = ticket(job, { ...build, version: null });
  assert.match(receipt, /1 项未验证 · 2 项未执行/);
  const replay = renderToStaticMarkup(
    createElement(ReplayPanel, {
      access,
      run: job,
      report: partial,
      replay: { runId: job.id, buildId: partial.buildId, digest: partial.digest, step: 0 },
      back: () => {},
      watch: () => {},
    }),
  );
  for (const html of [receipt, replay]) {
    assert.match(html, /预期 170 · 实测 未定位到身高/);
    assert.equal(html.match(/>未执行</g)?.length, 2);
    assert.ok(html.includes('填写体重') && html.includes('查看目标'));
    assert.doesNotMatch(html, /0 \/ 3|读数相符|¥170|¥65|未通过|AI 判定/);
  }
});
test('receipts and replay distinguish interrupted checks, confirmed defects, retries and skipped checks', () => {
  const checks = [
    check,
    { ...check, id: 'c2', action: '填写月投金额' },
    { ...check, id: 'c3', action: '修改目标金额' },
    { ...check, id: 'c4', action: '生成规划' },
  ];
  const trial = { ...build, version: null };
  const mixed: Attempt = {
    ...report,
    status: 'failed',
    steps: [
      { ...failure.steps[0], retries: 1 },
      { ...report.steps[0], checkId: 'c2', action: checks[1].action, retries: 2 },
      {
        ...report.steps[0],
        checkId: 'c3',
        action: checks[2].action,
        status: 'unverified',
        issue: 'action_limit',
        retries: 1,
        actual: '本项已执行 12 个动作，仍未完成。',
      },
    ],
    note: '有一项与预期不符。',
  };
  const job = { ...run, checks, attempts: [mixed] };
  const review = { run: job, build: trial, base: trial, report: mixed, disabled: false, start: () => {} };
  const receipt = ticket(job, trial, review);
  assert.match(receipt, /1 项通过 · 1 项未通过 · 1 项未验证 · 1 项未执行/);
  const replay = renderToStaticMarkup(
    createElement(ReplayPanel, {
      access,
      run: job,
      report: mixed,
      replay: { runId: job.id, buildId: mixed.buildId, digest: mixed.digest, step: 2 },
      back: () => {},
      watch: () => {},
      review,
    }),
  );
  for (const html of [receipt, replay]) {
    assert.match(html, /实测 ¥21 · 验收重试 1 次/);
    assert.match(html, /实测 ¥26 · 验收重试 2 次/);
    assert.match(html, /操作次数受限<\/strong> · 验收重试 1 次 · 本项已执行 12 个动作/);
    assert.doesNotMatch(html, /实测 本项|action_limit|修复前/);
    assert.equal(html.match(/>未执行</g)?.length, 1);
    assert.match(html, /立即修复会先重试验收，确认应用有问题才改稿/);
  }
});
test('a model or verifier interruption explains what stopped, without claiming an application defect', () => {
  for (const [issue, label] of [
    ['target', '控件定位失败'],
    ['navigation', '操作中断'],
    ['judgment_invalid', '判定无效'],
    ['judgment_error', '判定异常'],
    ['privacy', '隐私保护'],
    ['evidence', '证据不足'],
    ['budget', '预算限制'],
    ['timeout', '验收超时'],
  ] as const) {
    const attempt: Attempt = {
      ...report,
      status: 'unverified',
      steps: [{ ...report.steps[0], status: 'unverified', issue, actual: '无法确认本次结果。', retries: 0 }],
      note: '保留试用稿。',
    };
    const html = ticket({ ...run, attempts: [attempt] }, { ...build, version: null });
    assert.ok(html.includes(label));
    assert.match(html, /1 项未验证/);
    assert.equal(html.match(/无法确认本次结果/g)?.length, 1);
    assert.doesNotMatch(html, /实测|未通过|验收重试|已通过/);
  }
});
test('timestamps seek in seconds and stay within the last decodable frame', () => {
  assert.equal(clock(61999), '01:01');
  assert.equal(clock(-3), '00:00');
  assert.equal(seekSeconds(2400, 3.05), 2.4);
  assert.equal(seekSeconds(9300, 5), 4.95);
  assert.equal(seekSeconds(700, Infinity), 0.7);
  assert.equal(seekSeconds(-200, 3), 0);
});
test('sample, clarification and review actions post separate authenticated commands without edit options', async (t) => {
  const calls: Array<[string, unknown]> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + access.token);
    calls.push([url, JSON.parse(String(init.body))]);
    return Response.json({ status: 'running' });
  });
  await buildSample(access);
  await buildSample(access, true);
  await answer(access, 'job', '燕麦拿铁改到 25 元');
  await runReview(access, 'recheck', build.id);
  await runReview(access, 'repair', build.id);
  assert.deepEqual(calls, [
    ['/api/projects/work/runs', { template: 'coffee' }],
    ['/api/projects/work/runs', { template: 'coffee-repair' }],
    ['/api/projects/work/runs/job/answer', { answer: '燕麦拿铁改到 25 元' }],
    ['/api/projects/work/runs', { action: 'recheck', baseBuildId: build.id }],
    ['/api/projects/work/runs', { action: 'repair', baseBuildId: build.id }],
  ]);
});
test('evidence is authenticated, content-addressed and checked before a Blob is exposed to the player', async (t) => {
  const bytes = 'recording';
  const digest = createHash('sha256').update(bytes).digest('hex');
  const signal = new AbortController().signal;
  let contentType = 'video/webm',
    body = bytes;
  const request = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/projects/work/evidence/' + digest);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('authorization'), 'Bearer ' + access.token);
    assert.equal(headers.get('accept'), 'video/webm');
    assert.equal(init.signal, signal);
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    return new Response(body, { headers: { 'Content-Type': contentType } });
  });
  await assert.rejects(evidence(access, '../other', 'video/webm', signal), /编号无效/);
  assert.equal(request.mock.callCount(), 0);
  const blob = await evidence(access, digest, 'video/webm', signal);
  assert.equal(await blob.text(), bytes);
  assert.equal(blob.type, 'video/webm');
  body = 'another attempt';
  await assert.rejects(evidence(access, digest, 'video/webm', signal), /记录不符/);
  contentType = 'image/png';
  await assert.rejects(evidence(access, digest, 'video/webm', signal), /没有找到/);
});

test('a question or answer never inherits the status of the previous accepted preview', () => {
  const next = { ...run, id: 'next', attempts: [], checks: [] };
  assert.equal(jobStatus({ ...next, status: 'waiting' }, build), '等你回复');
  assert.equal(jobStatus({ ...next, status: 'running' }, build), '正在制作');
  assert.equal(jobStatus(next, build), '已回复');
  assert.equal(jobStatus({ ...next, status: 'cancelled' }, build), '已停止');
  const fixing = { ...run, status: 'running' as const, attempts: [failure] };
  assert.equal(
    jobStatus(fixing, { ...build, id: failure.buildId, digest: failure.digest, version: null }),
    '修复中',
  );
  assert.equal(jobStatus(fixing, { ...build, version: null }), '正在复验');
  assert.equal(jobStatus(run, build), '验收通过');
});

test('numeric checkpoints use yuan only when the result label explicitly identifies a price', () => {
  for (const target of ['数量', '计数', '积分合计', '总计', '应付笔数', '总价（美元）', '达成率%']) {
    const zero = { ...check, target, expected: '0' };
    const job = {
      ...run,
      checks: [zero],
      attempts: [{ ...report, steps: [{ ...report.steps[0], expected: '0', actual: '0' }] }],
    };
    const receipt = ticket(job, build);
    assert.match(receipt, /预期 0 · 实测 0/);
    assert.doesNotMatch(receipt, /¥/);
    const proposal = renderToStaticMarkup(createElement(Checks, { active: true, checks: [zero] }));
    assert.doesNotMatch(proposal, /¥/);
  }
  for (const target of ['应付', '应付金额：', '订单总价', '实付合计', '总费用（元）']) {
    const job = { ...run, checks: [{ ...check, target }] };
    assert.match(ticket(job, build), /预期 ¥26 · 实测 ¥26 · 修复前 ¥21/);
  }
});

test('recording controls and fallback still show the selected checkpoint time, independently of duration', () => {
  const at = report.steps[0].atMs;
  const replay = { runId: run.id, buildId: report.buildId, digest: report.digest, step: 0 };
  function player(attempt: Attempt) {
    return renderToStaticMarkup(
      createElement(ReplayPanel, {
        access,
        run: { ...run, attempts: [attempt] },
        report: attempt,
        replay,
        back: () => {},
        watch: () => {},
      }),
    );
  }
  const video = player(report);
  assert.match(video, /aria-label="播放验收录像"/);
  assert.match(video, /type="range" aria-label="验收录像进度"/);
  assert.ok(video.includes('aria-valuetext="' + clock(at) + ' / ' + clock(report.durationMs) + '"'));
  assert.ok(video.includes('value="' + at + '"'));
  assert.ok(video.includes('class="at">' + clock(at)));
  assert.match(video, /返回试用/);
  const still = player({ ...report, status: 'unverified', video: null, durationMs: 0 });
  assert.ok(still.includes('实拍截图 ' + clock(at)));
  assert.doesNotMatch(still, /验收录像进度/);
  const steps = [report.steps[0], { ...report.steps[0], atMs: 2700 }];
  assert.equal(stepAt(steps, 0), 0);
  assert.equal(stepAt(steps, 2699), 0);
  assert.equal(stepAt(steps, 2700), 1);
  assert.equal(stepAt(steps, 3000), 1);
});

const ask = { text: '想调整哪一杯？', choices: ['热拿铁', '冰拿铁'] };
function conversation(
  job: Partial<Job>,
  replies: Pick<Project['messages'][number], 'role' | 'content' | 'question'>[],
  locked = false,
) {
  const data: Project = {
    project: { id: access.projectId, name: access.name, createdAt: run.createdAt },
    runs: [{ ...run, checks: [], attempts: [], ...job }],
    builds: [],
    versions: [],
    currentVersionId: null,
    publishedVersionId: null,
    workingBuildId: null,
    publicationKey: null,
    publicationUrl: null,
    lastSeq: replies.length + 1,
    messages: [{ role: 'user' as const, content: '调整价格' }, ...replies].map((item, i) => ({
      ...item,
      id: String(i),
      runId: run.id,
      createdAt: run.createdAt,
    })),
  };
  return renderToStaticMarkup(
    createElement(Conversation, {
      access,
      data,
      locked,
      select: () => {},
      watch: () => {},
      reply: () => {},
    }),
  );
}

test('pending clarifications always have one card, including legacy or free-text questions', () => {
  const message = { role: 'assistant' as const, content: ask.text };
  const pending = { status: 'waiting' as const, question: ask };
  for (const item of [message, { ...message, question: ask }]) {
    const html = conversation(pending, [item]);
    assert.equal(html.match(/>想调整哪一杯？</g)?.length, 1);
    assert.equal(html.match(/class="answer-choice"/g)?.length, 2);
    assert.match(html, /我想自己填写/);
    assert.match(conversation(pending, [item], true), /class="answer-choice" disabled=""/);
  }
  const open = conversation({ ...pending, question: { text: '新价格是多少？', choices: [] } }, []);
  assert.match(open, /需要你确认/);
  assert.match(open, /新价格是多少/);
  assert.match(open, /填写你的回答/);
  assert.doesNotMatch(open, /answer-choice/);
});

test('answered and cancelled questions remain readable without reactivating during design review', () => {
  const message = { role: 'assistant' as const, content: ask.text, question: ask };
  const design: Design = { batch: 'b', round: 1, status: 'waiting', options: [] };
  const history = conversation({ status: 'waiting', question: { text: '请选稿', choices: [] }, design }, [
    message,
    { role: 'user', content: '热拿铁' },
    { role: 'assistant', content: '请选稿' },
  ]);
  assert.match(history, /已回复/);
  assert.match(history, /class="answered-choice">热拿铁/);
  assert.match(history, /冰拿铁/);
  assert.doesNotMatch(history, /answer-choice|需要你确认|填写你的回答/);
  const cancelled = conversation({ status: 'cancelled' }, [message]);
  assert.match(cancelled, /已结束/);
  assert.doesNotMatch(cancelled, /已选|已回复|answer-choice/);
  const plain = conversation({}, [{ role: 'assistant', content: '还有其他问题吗？' }]);
  assert.doesNotMatch(plain, /question-card/);
});

test('the conversation shows every ready batch, the chosen design and artwork without exposing controls or tickets', () => {
  const image = {
    id: 'one',
    title: '手绘菜单',
    description: '',
    status: 'ready' as const,
    digest: 'a'.repeat(64),
  };
  const previous: Design = {
    batch: 'first',
    round: 1,
    status: 'waiting',
    options: [image, { ...image, id: 'two', title: '失败稿', status: 'failed' }],
  };
  const design: Design = {
    batch: 'second',
    round: 2,
    status: 'selected',
    chosen: 'two',
    options: [
      { ...image, title: '现代简约' },
      { ...image, id: 'two', title: '复古海报' },
    ],
  };
  const render = (data: Partial<Job>) =>
    renderToStaticMarkup(
      createElement(RunImages, {
        access,
        run: { ...run, ...data },
      }),
    );
  const html = render({
    previousDesigns: [previous],
    design,
    images: [
      { source: 'qwen', title: '咖啡豆', digest: 'd'.repeat(64) },
      { source: 'pixabay', title: '咖啡杯', digest: 'e'.repeat(64), url: 'https://pixabay.com/coffee/' },
      {
        source: 'pixabay',
        title: '茶壶',
        digest: 'f'.repeat(64),
        url: 'https://pixabay.com.example.org/coffee/',
      },
    ],
  });
  assert.match(html, /第 1 组.*已换组.*手绘菜单.*第 2 组.*现代简约.*已选.*复古海报/);
  assert.match(html, /本轮配图.*咖啡豆.*千问生成.*咖啡杯.*Pixabay/);
  assert.match(html, /href="https:\/\/pixabay.com\/coffee\/"/);
  assert.doesNotMatch(html, /example.org|<details|失败稿|用这版|fake-project-ticket/);
  assert.match(render({ design: { ...design, status: 'skipped' } }), /已跳过/);
  assert.equal(render({}), '');
});

const visual: VisualReport = {
  mode: 'full',
  status: 'passed',
  frames: [
    { view: 'desktop', screenshot: 'a'.repeat(64) },
    { view: 'mobile', screenshot: 'b'.repeat(64) },
    { view: 'interaction', screenshot: report.steps[0].screenshot! },
  ],
  issues: [],
  note: '已检查桌面和手机首屏及操作后的画面。',
};
const broken: VisualReport = {
  ...visual,
  status: 'failed',
  needsArtwork: true,
  issues: [
    {
      view: 'mobile',
      kind: 'wrong_image',
      severity: 'blocking',
      detail: '插画内嵌了不一致的价格。',
      box: { x: 100, y: 250, w: 450, h: 240 },
    },
  ],
};
test('an old unverified visual failure can be rechecked or repaired from the current receipt and replay', () => {
  const trial = { ...build, version: null };
  const legacy: Attempt = { ...report, status: 'unverified', visual: broken };
  const job = { ...run, attempts: [failure, legacy] };
  const current = workingReview({ workingBuildId: trial.id, builds: [trial], runs: [job] });
  assert.ok(current);
  const controls = { ...current, disabled: false, start: () => {} };
  const replay = (attempt: Attempt) =>
    renderToStaticMarkup(
      createElement(ReplayPanel, {
        access,
        run: job,
        report: attempt,
        preview: trial,
        replay: { runId: job.id, buildId: attempt.buildId, digest: attempt.digest, step: null },
        back: () => {},
        watch: () => {},
        review: controls,
      }),
    );
  for (const html of [ticket(job, trial, controls), replay(legacy)]) {
    assert.match(html, /重新验收<\/button>/);
    assert.match(html, /立即修复<\/button>/);
    assert.match(html, /最多.*2 轮/);
    assert.match(html, /模型费用/);
  }
  assert.doesNotMatch(replay(failure), /重新验收|立即修复/);
  assert.doesNotMatch(ticket(job, trial, { ...controls, start: undefined }), /重新验收|立即修复/);
  const locked = ticket(job, trial, { ...controls, disabled: true });
  assert.equal(locked.match(/<button [^>]*disabled/g)?.length, 2);
});
test('an unchanged recheck uses the new recording but keeps the working version as the next action target', () => {
  const copy = { ...build, id: 'copy', version: null, runId: 'recheck' };
  const latest: Job = {
    ...run,
    id: copy.runId,
    action: 'recheck',
    baseBuildId: build.id,
    attempts: [{ ...report, buildId: copy.id }],
  };
  const data = { workingBuildId: build.id, builds: [build, copy], runs: [run, latest] };
  const current = workingReview(data);
  assert.ok(current);
  assert.equal(current.base.id, build.id);
  assert.equal(current.build.id, copy.id);
  assert.equal(current.run.id, latest.id);
  const controls = { ...current, disabled: false, start: () => {} };
  assert.doesNotMatch(ticket(run, build, controls), /重新验收|立即修复/);
  const html = ticket(latest, copy, controls);
  assert.match(html, /class="stamp">已通过/);
  assert.match(html, /V1 复查/);
  assert.match(html, /重新验收/);
  assert.doesNotMatch(html, /立即修复/);
  for (const stale of [
    { builds: [build, { ...copy, snapshotId: 'other' }] },
    { builds: [build, { ...copy, digest: failure.digest }] },
    { runs: [run, { ...latest, action: undefined }] },
    { runs: [run, { ...latest, baseBuildId: 'another' }] },
    { runs: [run, { ...latest, attempts: [failure] }] },
  ])
    assert.equal(workingReview({ ...data, ...stale })?.build.id, build.id);
  assert.equal(workingReview({ ...data, workingBuildId: null }), undefined);
  assert.equal(workingReview({ ...data, builds: [{ ...build, snapshotId: null }] }), undefined);
  assert.equal(workingReview({ ...data, runs: [{ ...run, checks: [] }] }), undefined);
});
test('recheck never announces a repair merely because its latest check failed', () => {
  const checking: Job = {
    ...run,
    action: 'recheck',
    status: 'running',
    attempts: [{ ...report, status: 'failed' }],
  };
  assert.equal(jobStatus(checking), '正在重新验收');
  assert.equal(jobStatus(checking, build), '正在保存');
  assert.equal(jobStatus({ ...checking, action: 'repair' }, build), '修复中');
  const initialRepair: Job = { ...checking, action: 'repair', attempts: [] };
  assert.equal(jobStatus(initialRepair), '正在复查原稿');
  assert.equal(jobStatus(initialRepair, build), '正在复查原稿');
});
test('a blocking visual issue can fail an otherwise successful verification and offers separate redraw consent', () => {
  const attempt: Attempt = { ...report, status: 'failed', visual: broken, note: '请核对插画。' };
  const job = { ...run, attempts: [attempt] };
  const trial = { ...build, version: null };
  assert.equal(statusFor(job, trial), '未通过');
  const html = ticket(job, trial);
  assert.match(html, /功能验收 1 \/ 1 项通过/);
  assert.match(html, /视觉验收 · AI 审查/);
  assert.match(html, /手机 · 插画内嵌了不一致的价格/);
  assert.match(html, /按需生成配图/);
  assert.match(html, /需修复/);
  assert.match(html, /查看桌面截图/);
  assert.match(html, /查看手机截图/);
  assert.match(html, /查看操作后截图/);
  assert.doesNotMatch(html, /打开配图选项|fake-project-ticket|修复前后对照|class="stamp">已通过/);
  for (const selected of [false, true]) {
    const receipt = renderToStaticMarkup(
      createElement(Ticket, {
        access,
        run: job,
        build: trial,
        number: 0,
        selected,
        select: () => {},
        watch: () => {},
        sample: false,
        openArtwork: () => {},
      }),
    );
    assert.equal(receipt.includes('打开配图选项'), selected);
  }
});
test('reverification compares the immediately preceding attempt and keeps advice non-blocking', () => {
  const issue: VisualReport = {
    ...visual,
    status: 'warning',
    issues: [{ view: 'desktop', kind: 'design', severity: 'advice', detail: '标题与正文间距较大。' }],
  };
  const before: Attempt = { ...failure, visual: { ...broken, frames: broken.frames.slice(0, 2) } };
  const after: Attempt = { ...report, visual: issue };
  const job = { ...run, attempts: [before, after] };
  assert.equal(statusFor(job, build), '已通过');
  const html = ticket(job, build);
  assert.match(html, /有建议/);
  assert.match(html, /桌面 · 标题与正文间距较大/);
  assert.match(html, /修复前后对照/);
  assert.doesNotMatch(html, /手机 · 插画内嵌|需修复|打开配图选项/);
  assert.equal(screenshotFor(job, build)?.digest, visual.frames[0].screenshot);
  const replay = (attempt: Attempt) =>
    renderToStaticMarkup(
      createElement(ReplayPanel, {
        access,
        run: job,
        report: attempt,
        replay: { runId: job.id, buildId: attempt.buildId, digest: attempt.digest, step: null },
        watch: () => {},
        back: () => {},
      }),
    );
  assert.match(replay(after), /修复前后对照/);
  assert.match(replay(before), /手机 · 插画内嵌/);
  assert.doesNotMatch(replay(before), /修复前后对照|标题与正文间距较大/);
});
test('visual evidence must be complete, internally consistent and bound to this attempt for approval', () => {
  for (const invalid of [
    { ...visual, frames: visual.frames.slice(0, 1) },
    { ...visual, frames: [...visual.frames, visual.frames[0]] },
    {
      ...visual,
      frames: visual.frames.map((f) => (f.view === 'mobile' ? { ...f, screenshot: 'invalid' } : f)),
    },
    {
      ...visual,
      frames: visual.frames.map((f) => (f.view === 'interaction' ? { ...f, screenshot: '9'.repeat(64) } : f)),
    },
    { ...visual, status: 'unverified' as const },
    { ...visual, issues: broken.issues },
  ]) {
    const job = { ...run, attempts: [{ ...report, visual: invalid }] };
    assert.equal(statusFor(job, build), '未验证');
    assert.doesNotMatch(ticket(job, build), /class="stamp">已通过/);
  }
  const basic: VisualReport = {
    ...visual,
    mode: 'basic',
    frames: visual.frames.slice(0, 2),
    note: '未调用视觉模型。',
  };
  const job = { ...run, attempts: [{ ...report, visual: basic }] };
  assert.equal(statusFor(job, build), '已通过');
  assert.match(ticket(job, build), /视觉验收 · 基础检查/);
  assert.doesNotMatch(ticket(job, build), /AI 审查|查看操作后截图/);
  assert.doesNotMatch(ticket(run, build), /视觉验收/);
});
