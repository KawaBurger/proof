import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { imageEstimate, type Design, type Health } from '../web/client.js';
import { DesignBoard, ImageOptions } from '../web/design.js';
import { Reference } from '../web/picker.js';

const health: Health = {
  mode: 'agent',
  ready: true,
  builder: true,
  database: true,
  modelConfigured: true,
  images: true,
  qwenImageMicro: 113_362,
};

test('image estimates use the configured price and round only the complete batch', () => {
  assert.equal(imageEstimate(), '约 ¥0.10');
  assert.equal(imageEstimate(100_000, 3), '约 ¥0.30');
  assert.equal(imageEstimate(health.qwenImageMicro), '约 ¥0.11');
  assert.equal(imageEstimate(health.qwenImageMicro, 2), '约 ¥0.23');
  assert.equal(imageEstimate(health.qwenImageMicro, 3), '约 ¥0.34');
  for (const editing of [false, true]) {
    const html = renderToStaticMarkup(
      createElement(ImageOptions, {
        health,
        editing,
        disabled: false,
        update: () => {},
        value: { design: false, assets: true, search: false },
      }),
    );
    assert.match(html, /最多 3 张约 ¥0\.34/);
    assert.equal(html.match(/3 张约 ¥0\.34/g)?.length, editing ? 1 : 2);
  }
});

test('retry, replacement and regeneration quote the current regional price', () => {
  const { qwenImageMicro } = health;
  for (const count of [2, 3]) {
    const options: Design['options'] = Array.from({ length: count }, (_, index) => ({
      id: String(index),
      title: '设计稿',
      description: '候选方案',
      status: 'failed',
      retryable: true,
    }));
    const html = renderToStaticMarkup(
      createElement(DesignBoard, {
        access: { projectId: 'test', token: 'test', name: 'test' },
        design: { status: 'waiting', batch: 'one', round: 1, options },
        qwenImageMicro,
        disabled: false,
        choose: () => {},
      }),
    );
    assert.match(html, /只重试失败稿 · 每张约 ¥0\.11/);
    assert.match(html, count === 2 ? /换一组 · 约 ¥0\.23/ : /换一组 · 约 ¥0\.34/);
  }
  for (const replaceable of [false, true]) {
    const html = renderToStaticMarkup(
      createElement(Reference, {
        item: {
          ticket: 'test',
          token: 'test',
          label: '封面',
          scope: 'one',
          image: true,
          replaceable,
          replaceImage: false,
        },
        qwenImageMicro,
        active: true,
        images: true,
        change: () => {},
      }),
    );
    assert.match(html, /约 ¥0\.11 \/ 张/);
  }
});
