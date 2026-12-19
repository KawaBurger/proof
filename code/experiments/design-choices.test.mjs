import assert from 'node:assert/strict';
import test from 'node:test';
import { newRound, nextImage, finishImage, choose, retryMissing } from './design-choices.mjs';

const brief = {
  publicBrief: '周末咖啡摊。燕麦拿铁 26 元、冰美式 24 元、抹茶拿铁 28 元。满 50 减 5，可加购和减杯。',
  directions: [
    { name: '插画菜单', layout: '暖色奶油纸，三幅手绘杯子横排，商品下方选数量，底部显示合计。' },
    { name: '快速点单', layout: '单色价目表，紧凑的商品行，右侧加减，右栏显示小票。' },
    { name: '单品特写', layout: '深色背景，左侧大幅摄影，右侧切换三款饮品并加购。' },
  ],
};
const pick = (round, i) => ({ roundId: round.id, choiceId: round.choices[i].id });

test('one static image per style, one common brief and one implementation decision', () => {
  let r = newRound(brief);
  for (const [i, { layout }] of brief.directions.entries()) {
    const request = nextImage(r);
    assert.equal(request.purpose, 'design_mockup');
    assert.equal(request.body.n, 1);
    assert.equal(request.body.size, '1440x900');
    assert.ok(request.body.prompt.includes(brief.publicBrief));
    assert.ok(request.body.prompt.includes(layout));
    assert.equal(nextImage(r), undefined);
    assert.equal(choose(r, pick(r, 0)), undefined);
    assert.ok(finishImage(r, { ...request, imageId: 'img_' + i }));
    assert.equal(finishImage(r, { ...request, imageId: 'img_duplicate' }), false);
  }
  r = JSON.parse(JSON.stringify(r)); // Reopen the saved round, no new generation.
  assert.equal(r.status, 'waiting');
  assert.equal(nextImage(r), undefined);
  const selection = { ...pick(r, 0), feedback: '保留插画，把底色调浅' };
  assert.deepEqual(choose(r, selection), {
    choiceId: selection.choiceId, imageId: 'img_0', layout: brief.directions[0].layout,
    feedback: selection.feedback,
  });
  assert.equal(choose(r, selection), undefined);
  assert.equal(choose(r, pick(r, 1)), undefined);
});

test('retry only confirmed missing images and reject stale completions', () => {
  const r = newRound({ ...brief, directions: brief.directions.slice(0, 2), mobile: true });
  const first = nextImage(r);
  assert.equal(first.body.size, '900x1600');
  assert.throws(() => finishImage(r, { ...first, imageId: 'https://invalid.test/a' }));
  finishImage(r, { ...first, imageId: 'img_first' });
  const failed = nextImage(r);
  finishImage(r, { ...failed, failed: true });
  assert.equal(choose(r, pick(r, 1)), undefined);
  assert.ok(retryMissing(r));
  const retry = nextImage(r);
  assert.notEqual(retry.requestId, failed.requestId);
  assert.deepEqual(retry.body, failed.body);
  assert.equal(finishImage(r, { ...failed, imageId: 'img_late' }), false);
  finishImage(r, { ...retry, imageId: 'img_new' });
  assert.equal(retryMissing(r), false);
  assert.equal(choose(r, pick(r, 0)).imageId, 'img_first');
});

test('cancellation and replacement invalidate earlier images and answers', () => {
  const old = newRound(brief);
  const pending = nextImage(old);
  old.status = 'cancelled';
  assert.equal(finishImage(old, { ...pending, imageId: 'img_late' }), false);
  assert.equal(nextImage(old), undefined);
  const active = newRound(brief);
  for (let i = 0; i < 3; i++) finishImage(active, { ...nextImage(active), imageId: 'img_' + i });
  assert.equal(choose(active, pick(old, 0)), undefined);
  assert.equal(choose(active, { ...pick(active, 0), choiceId: old.choices[0].id }), undefined);
  assert.equal(choose(active, pick(active, 2)).imageId, 'img_2');
});
