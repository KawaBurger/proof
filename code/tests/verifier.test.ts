import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import { buildApp } from '../server/executor/index.js';
import { coffeeFiles } from '../server/jobs.js';
import { verifyEmoji } from '../server/runner/smoke.js';
import {
  openVerifier,
  verifierReady,
  verifierFlags,
  VERIFIER_IMAGE,
  VerifierError,
  type Observation,
} from '../server/verifier/index.js';

const docker = {
  skip: process.env.PROOF_TEST_DOCKER !== '1' && 'Run npm run setup before testing the Chromium container.',
  timeout: 55_000,
};
const code = (expected: string) => (error: unknown) =>
  error instanceof VerifierError && error.code === expected;
const find = (state: Observation, name: string) => {
  const control = state.controls.find((item) => item.name === name);
  assert.ok(control, 'Expected ' + name);
  return control.id;
};

test('verifier rejects oversized or cancelled projects before spawning a browser', async () => {
  await assert.rejects(
    openVerifier('x'.repeat(2 * 1024 * 1024 + 1), new AbortController().signal),
    code('limit'),
  );
  await assert.rejects(openVerifier('<main>cancelled</main>', AbortSignal.abort()), code('cancelled'));
});

test('Chromium renders red aria-hidden apples in interaction and visual screenshots', docker, async () => {
  await verifyEmoji(AbortSignal.timeout(45_000));
});

test(
  'masked checkpoints preserve live form values, focus, scroll, and the original replay',
  docker,
  async (t) => {
    const html = `<!doctype html><meta charset=utf-8><style>
    body{margin:0;min-height:1800px}input,select,textarea{display:block;width:260px;height:50px;box-sizing:border-box;background:red}
    </style><input aria-label="身高" type="number" placeholder="170">
    <select aria-label="活动量"><option>轻度</option><option>中度</option></select>
    <textarea aria-label="备注">早餐</textarea><output>等待输入</output>
    <input aria-label="页尾" style="margin-top:1200px" value="不可滚动到这里">
    <script>
    const height=document.querySelector('input'),out=document.querySelector('output');
    height.onblur=()=>out.textContent='丢失焦点';
    height.oninput=()=>out.textContent='已输入';
    window.onscroll=()=>out.textContent='发生滚动';
    </script>`;
    const session = await openVerifier(html, new AbortController().signal);
    t.after(() => session.close());
    const start = await session.observe();
    const before = await session.checkpoint!();
    assert.deepEqual(before.observation, start);
    assert(!before.sensitive);
    const field = find(start, '身高');
    const typed = await session.act({ kind: 'fill', id: field, value: '170' });
    assert.equal(typed.sensitive, true);
    const after = await session.checkpoint!();
    assert(!after.sensitive);
    assert.deepEqual(after.observation, typed.observation);
    assert.equal(after.observation.controls.find((c) => c.id === field)?.value, '170');
    assert.equal(after.observation.controls.find((c) => c.role === 'combobox')?.value, '轻度');
    assert.match(after.observation.text, /已输入/);
    assert.doesNotMatch(after.observation.text, /发生滚动|丢失焦点/);
    for (const shot of [before, after, typed]) {
      const { data, info } = await sharp(shot.screenshot)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      assert.equal(info.width, 960);
      assert.equal(info.height, 800);
      for (const y of [25, 75, 125]) {
        const index: number = (info.width * y + 160) * info.channels;
        assert.equal(data.subarray(index, index + 3).toString('hex'), shot === typed ? 'ff0000' : 'dedad1');
      }
    }
    const selected = await session.act({
      kind: 'select',
      id: start.controls.find((c) => c.role === 'combobox')!.id,
      value: '中度',
    });
    const current = await session.checkpoint!();
    assert.equal(current.observation.controls.find((c) => c.role === 'combobox')?.value, '中度');
    assert.deepEqual(current.observation, selected.observation);
    assert(!current.sensitive);
    assert.deepEqual(await session.observe(), current.observation);
    const recording = await session.finish();
    assert(recording.durationMs > selected.atMs && recording.video.length > 1024);
  },
);

test('private live checkpoints are never cleared for model input by a mask', docker, async (t) => {
  const session = await openVerifier(
    `<!doctype html><input type="password"><input type="file">
  <input id="contact" aria-label="联系"><input value="原有文字">
  <button onclick="document.querySelectorAll('input[type]').forEach(el=>el.remove())">去掉字段</button>
  <button onclick="document.body.innerHTML='<span data-private>仅自己可见</span>'">打开私密区</button>`,
    new AbortController().signal,
  );
  t.after(() => session.close());
  const first = await session.checkpoint!();
  assert.equal(first.sensitive, true);
  await session.act({ kind: 'click', id: find(first.observation, '去掉字段') });
  const plain = await session.checkpoint!();
  assert(!plain.sensitive);
  assert.equal(plain.observation.controls.find((c) => c.value === '原有文字')?.name, '输入框');
  await session.act({ kind: 'fill', id: find(plain.observation, '联系'), value: 'demo@example.org' });
  assert.equal((await session.checkpoint!()).sensitive, true);
  await session.act({ kind: 'click', id: find(plain.observation, '打开私密区') });
  assert.equal((await session.checkpoint!()).sensitive, true);
});

test(
  'real Chromium records the coffee boundary and a fresh session has an independent cart',
  docker,
  async (t) => {
    assert(await verifierReady());
    const { html } = await buildApp({ files: await coffeeFiles() });
    const session = await openVerifier(html, new AbortController().signal);
    t.after(() => session.close());
    let state = await session.observe();
    assert.match(state.text, /应付\s*¥0/);
    const previous = find(state, '增加冰美式');
    let timestamp = 0;
    const motions = [
      ['增加燕麦拿铁', 26],
      ['增加冰美式', 45],
      ['减少冰美式', 26],
    ] as const;
    const screenshots: Buffer[] = [];
    for (const [name, amount] of motions) {
      const step = await session.act({ kind: 'click', id: find(state, name) });
      state = step.observation;
      assert.equal(find(state, '增加冰美式'), previous);
      assert.equal(state.text.match(/应付\s*¥(\d+)/)?.[1], String(amount));
      assert(step.atMs > timestamp);
      timestamp = step.atMs;
      assert.equal(step.screenshot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
      assert.equal(step.screenshot.readUInt32BE(16), 960);
      assert.equal(step.screenshot.readUInt32BE(20), 800);
      screenshots.push(step.screenshot);
    }
    assert(!screenshots[0].equals(screenshots[1]));
    const frames = await session.visual!();
    assert.deepEqual(
      frames.map(({ view, screenshot }) => [view, screenshot.readUInt32BE(16), screenshot.readUInt32BE(20)]),
      [
        ['desktop', 1440, 900],
        ['mobile', 390, 844],
      ],
    );
    assert(frames.every((item) => !item.sensitive && item.issues.length === 0));
    assert.deepEqual(await session.observe(), state);
    await assert.rejects(session.visual!(), code('limit'));
    const { video, durationMs } = await session.finish();
    assert.equal(video.subarray(0, 4).toString('hex'), '1a45dfa3');
    assert(video.includes('webm') && video.includes('V_VP8'));
    assert(video.length > 10_000);
    assert(durationMs > timestamp);
    await assert.rejects(session.observe(), code('session'));
    const next = await openVerifier(html, new AbortController().signal);
    t.after(() => next.close());
    assert.match((await next.observe()).text, /应付\s*¥0/);
  },
);

test(
  'visual checks use independent initial states, preserve the recording and ignore page-defined DOM methods',
  docker,
  async (t) => {
    const html = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
  <style>body {margin:0} main{display:flex;align-items:start} button {width:100px;height:44px}
  @media(max-width:600px) { main{width:700px} header{position:fixed;inset:0 0 auto;height:64px;background:white} }</style>
  <main><button onclick="document.querySelector('img').remove();this.innerText='已操作'">确认</button>
    <img width=64 height=64 src="data:image/png;base64,AA==" alt="商品图片"></main>
  <header></header>
  <script>document.elementFromPoint = () => document.querySelector('button');</script>`;
    const session = await openVerifier(html, new AbortController().signal);
    t.after(() => session.close());
    const step = await session.act({ kind: 'click', id: find(await session.observe(), '确认') });
    assert.match(step.observation.text, /已操作/);
    const [desktop, mobile] = await session.visual!();
    assert.deepEqual(
      desktop.issues.map((i) => i.kind),
      ['missing_image'],
    );
    assert.deepEqual(mobile.issues.map((i) => i.kind).sort(), [
      'blocked_control',
      'missing_image',
      'overflow',
    ]);
    for (const { box, detail } of mobile.issues) {
      assert(
        box &&
          box.x >= 0 &&
          box.y >= 0 &&
          box.w > 0 &&
          box.h > 0 &&
          box.x + box.w <= 1000 &&
          box.y + box.h <= 1000,
      );
      assert.doesNotMatch(detail, /商品图片|确认|已操作/);
    }
    assert.match((await session.observe()).text, /已操作/);
    assert((await session.finish()).durationMs > step.atMs);
  },
);

test(
  'visual privacy masks field values and private regions, and marks sensitive text without exposing it',
  docker,
  async (t) => {
    const html = `<!doctype html><style>
    body {margin:0} input,div { display:block;box-sizing:border-box;width:220px;height:44px;background:red }
    @media(min-width:500px){p {display:none}}
    </style><input value="示例"><input type="password"><div data-private>遮盖此处</div>
    <div contenteditable>留言</div><p>demo@example.org</p>`;
    const session = await openVerifier(html, new AbortController().signal);
    t.after(() => session.close());
    assert.equal((await session.act({ kind: 'observe' })).sensitive, true);
    const frames = await session.visual!();
    for (const frame of frames) {
      assert.equal(frame.sensitive, true);
      assert.deepEqual(frame.issues, []);
      const { data, info } = await sharp(frame.screenshot)
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      for (const y of [16, 60, 104, 148]) {
        const index = (info.width * y + 50) * info.channels;
        assert.equal(data.subarray(index, index + 3).toString('hex'), 'dedad1');
      }
    }
  },
);

test(
  'intentional scroll areas and deferred images stay clean, private mobile text is flagged independently',
  docker,
  async (t) => {
    const html = `<!doctype html><style>@media(min-width:500px){p{display:none}}</style>
  <main style="overflow-x:auto;width:290px"><article style="width:740px">卡片</article></main>
  <img loading="lazy" width="72" height="72" src="data:image/png;base64,AA==">
  <select><option>上午</option><option>下午</option></select>
  <p>demo@example.org</p>`;
    const session = await openVerifier(html, new AbortController().signal);
    t.after(() => session.close());
    const [desktop, mobile] = await session.visual!();
    assert(!desktop.sensitive);
    assert.equal(mobile.sensitive, true);
    assert.deepEqual([...desktop.issues, ...mobile.issues], []);
  },
);

test('an empty React mount is blank, not an implied visual pass', docker, async (t) => {
  const session = await openVerifier('<!doctype html><div id="root"></div>', new AbortController().signal);
  t.after(() => session.close());
  for (const frame of await session.visual!())
    assert.deepEqual(
      frame.issues.map((i) => i.kind),
      ['blank'],
    );
});

test(
  'control IDs expire when a target vanishes, and typed actions have no URL or script channel',
  docker,
  async (t) => {
    const html = `<!DOCTYPE html><html lang="zh-CN"><body>
  <input aria-label="姓名"><select aria-label="时间"><option value="am">上午</option><option value="pm">下午</option></select>
  <button onclick="this.remove()">移除</button><button disabled>不可点</button>
  <output></output>
  <script>
    const field=document.querySelector('input');
    field.onkeydown=e=>{ if(e.key==='Enter') document.querySelector('output').textContent=field.value+' '+document.querySelector('select').value };
    fetch('https://example.invalid/').catch(()=>document.body.append('请求已拦截'));
  </script></body></html>`;
    const session = await openVerifier(html, new AbortController().signal);
    t.after(() => session.close());
    const start = await session.observe();
    assert.match(start.text, /请求已拦截/);
    assert.equal(start.controls.find((c) => c.name === '不可点')?.disabled, true);
    const input = find(start, '姓名');
    const select = start.controls.find((c) => c.role === 'combobox')!;
    assert(select.name.includes('下午'));
    const button = find(start, '移除');
    await assert.rejects(
      session.act({ kind: 'click', id: 'document.querySelector("button")' }),
      code('target'),
    );
    await assert.rejects(session.act({ kind: 'press', id: input, value: 'Control+T' }), code('target'));
    await assert.rejects(
      session.act({ kind: 'click', id: button, url: 'https://example.invalid' } as never),
      code('target'),
    );
    await session.act({ kind: 'fill', id: input, value: '小林' });
    await session.act({ kind: 'select', id: select.id, value: '下午' });
    const step = await session.act({ kind: 'press', id: input, value: 'Enter' });
    assert.equal(step.sensitive, true);
    assert.match(step.observation.text, /小林 pm/);
    await session.act({ kind: 'click', id: button });
    await assert.rejects(session.act({ kind: 'click', id: button }), code('target'));
    const snapshot = await session.act({ kind: 'observe' });
    assert(!snapshot.observation.controls.some((c) => c.id === button));
    assert((await session.finish()).durationMs > snapshot.atMs);
  },
);

test(
  'a real pointer reaches a disabled decrement button at zero without activating it or bypassing a cover',
  docker,
  async (t) => {
    const html = `<!doctype html><html lang="zh-CN"><body>
      <main>数量 <output id="count">1</output></main>
      <button id="minus" style="width:144px;height:52px">减少数量</button>
      <output id="presses">按下 0</output>
      <div style="position:relative;display:inline-block">
        <button disabled>遮挡按钮</button>
        <div style="position:absolute;inset:0" onpointerdown="document.body.append('误操作')"></div>
      </div>
      <input disabled aria-label="不可用输入"><select disabled aria-label="不可用选择"></select>
      <input type="button" disabled value="禁用输入按钮">
      <button aria-disabled="true">仅语义禁用</button>
      <script>
        const button=document.getElementById('minus'), output=document.getElementById('count');
        let n=1, down=0;
        button.onpointerdown=e=>{
          if(e.isTrusted && button.disabled) document.getElementById('presses').textContent='按下 '+(++down);
        };
        button.onclick=()=>{output.textContent=String(--n);button.disabled=n===0};
      </script>
    </body></html>`;
    const session = await openVerifier(html, new AbortController().signal);
    t.after(() => session.close());
    const initial = await session.observe();
    assert.deepEqual(
      initial.controls.map((c) => c.name),
      ['减少数量', '遮挡按钮'],
    );
    const id = find(initial, '减少数量');
    assert.equal(initial.controls[0].disabled, undefined);
    const zero = await session.act({ kind: 'click', id });
    assert.match(zero.observation.text, /数量\s*0/);
    assert.equal(find(zero.observation, '减少数量'), id);
    assert.equal(zero.observation.controls[0].disabled, true);
    await assert.rejects(session.act({ kind: 'press', id, value: 'Enter' }), code('target'));
    const limit = await session.act({ kind: 'click', id });
    assert.match(limit.observation.text, /数量\s*0/);
    assert.match(limit.observation.text, /按下 1/);
    assert.equal(limit.observation.controls[0].disabled, true);
    assert(limit.atMs > zero.atMs);
    const clear = await session.act({ kind: 'observe' });
    assert.deepEqual(clear.observation, limit.observation);
    assert(
      !clear.screenshot.equals(limit.screenshot),
      'the pointer should be visible in the boundary screenshot',
    );
    await assert.rejects(
      session.act({ kind: 'click', id: find(clear.observation, '遮挡按钮') }),
      code('target'),
    );
    assert.doesNotMatch((await session.observe()).text, /误操作/);
    assert((await session.finish()).durationMs > clear.atMs);
  },
);

test(
  'the verifier is a non-root, read-only container without network, Docker access or host credentials',
  docker,
  () => {
    const probe = `
    const fs=require('node:fs');
    const status=fs.readFileSync('/proc/self/status','utf8');
    console.log(JSON.stringify({
      uid:process.getuid(),network:Object.keys(require('node:os').networkInterfaces()),
      exposesSecret:!!process.env.PROOF_PRIVATE_CANARY,
      socket:fs.existsSync('/var/run/docker.sock'),capabilities:/CapEff:\\s+0+\\n/.test(status),
      noNewPrivs:/NoNewPrivs:\\s+1/.test(status),
      readonly:fs.readFileSync('/proc/mounts','utf8').split('\\n')
        .map(line=>line.split(' ')).some(parts=>parts[1]==='/' && parts[3].split(',').includes('ro'))
    }));
  `;
    const output = execFileSync(
      'docker',
      ['run', '--rm', ...verifierFlags, '--entrypoint=node', VERIFIER_IMAGE, '-e', probe],
      { encoding: 'utf8', timeout: 10_000, env: { ...process.env, PROOF_PRIVATE_CANARY: randomUUID() } },
    );
    assert.deepEqual(JSON.parse(output), {
      uid: 1000,
      network: ['lo'],
      exposesSecret: false,
      socket: false,
      capabilities: true,
      noNewPrivs: true,
      readonly: true,
    });
  },
);

test('aborting in flight closes the session and kills only its own verifier container', docker, async () => {
  const ids = () =>
    execFileSync(
      'docker',
      ['ps', '-a', '--filter', `name=proof-verify-${process.pid}-`, '--format', '{{.ID}}'],
      {
        encoding: 'utf8',
      },
    )
      .trim()
      .split('\n')
      .filter(Boolean);
  const before = new Set(ids());
  const ctrl = new AbortController();
  const session = await openVerifier('<!doctype html><button>开始</button>', ctrl.signal);
  try {
    assert.equal(ids().filter((id) => !before.has(id)).length, 1);
    const steps = session.act({ kind: 'observe' });
    ctrl.abort();
    await assert.rejects(steps, code('cancelled'));
    await assert.rejects(session.observe(), code('cancelled'));
  } finally {
    await Promise.all([session.close(), session.close()]);
  }
  assert.deepEqual(
    ids().filter((id) => !before.has(id)),
    [],
  );
});
