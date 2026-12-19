// Execute as proof-web with a clean environment on a drained deployment.
// No database, model or secret is involved.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import { buildApp, isBuilderReady } from '../executor/index.js';
import { openVerifier, verifierReady } from '../verifier/index.js';
import { assertWebIsolation } from './client.js';

// A missing glyph still appears in innerText. In this monochrome fixture only
// a rendered apple can contribute red pixels to the first line.
async function applePixels(screenshot: Buffer) {
  const rgb = await sharp(screenshot)
    .extract({ left: 0, top: 0, width: 300, height: 128 })
    .removeAlpha()
    .raw()
    .toBuffer();
  let red = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i] > 140 && rgb[i] > rgb[i + 1] + 60 && rgb[i] > rgb[i + 2] + 45) red++;
  }
  assert(red > 1000, '验收截图未显示彩色苹果，请检查 Emoji 字体。');
  return red;
}

export async function verifyEmoji(signal: AbortSignal) {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <body style="margin:0;color:black;background:white">
    <div aria-hidden="true" style="font:96px/128px sans-serif">🍎</div>
    <button onclick="this.previousElementSibling.textContent+='🍎'">增加苹果</button>`;
  const session = await openVerifier(html, signal);
  try {
    const initial = await session.act({ kind: 'observe' });
    const add = initial.observation.controls.find((item) => item.name === '增加苹果');
    assert(add);
    const first = await applePixels(initial.screenshot);
    const next = await session.act({ kind: 'click', id: add.id });
    const second = await applePixels(next.screenshot);
    assert(second > first * 1.8, '点击后验收截图未显示第二个苹果。');
    const frames = await session.visual!();
    for (const frame of frames) await applePixels(frame.screenshot);
    return [first, second];
  } finally {
    await session.close();
  }
}

async function smoke() {
  assert.equal(process.env.NODE_ENV, 'production');
  await assertWebIsolation();
  assert(await isBuilderReady());
  assert(await verifierReady());
  const signal = AbortSignal.timeout(75_000);
  const emojiRedPixels = await verifyEmoji(signal);
  const { html, digest } = await buildApp({
    files: {
      'src/App.tsx': await readFile(new URL('../../fixtures/coffee/App.tsx', import.meta.url), 'utf8'),
      'src/style.css': await readFile(new URL('../../fixtures/coffee/style.css', import.meta.url), 'utf8'),
    },
    signal,
  });
  const session = await openVerifier(html, signal);
  try {
    const initial = await session.observe();
    assert.match(initial.text, /应付\s*¥0/);
    const before = await session.checkpoint!();
    assert.deepEqual(before.observation, initial);
    const add = initial.controls.find((item) => item.name === '增加燕麦拿铁');
    assert(add);
    const step = await session.act({ kind: 'click', id: add.id });
    assert.match(step.observation.text, /应付\s*¥26/);
    const after = await session.checkpoint!();
    assert.deepEqual(after.observation, step.observation);
    assert(!before.sensitive && !after.sensitive && !before.screenshot.equals(after.screenshot));
    const frames = await session.visual!();
    assert.deepEqual(
      frames.map((frame) => frame.view),
      ['desktop', 'mobile'],
    );
    assert(frames.every((frame) => !frame.sensitive && !frame.issues.length));
    assert.match((await session.observe()).text, /应付\s*¥26/);
    const { video, durationMs } = await session.finish();
    assert(durationMs > step.atMs && video.length > 10_000);
    console.log(
      JSON.stringify({
        ok: true,
        digest,
        emojiRedPixels,
        screenshotBytes: step.screenshot.length,
        checkpointBytes: [before.screenshot.length, after.screenshot.length],
        visualBytes: frames.map((frame) => frame.screenshot.length),
        videoBytes: video.length,
        durationMs,
      }),
    );
  } finally {
    await session.close();
  }
}

if (import.meta.main) {
  smoke().catch(() => {
    console.error('隔离验收未通过，请检查 Web 权限、执行服务状态和镜像，并确认当前没有其他任务。');
    process.exitCode = 1;
  });
}
