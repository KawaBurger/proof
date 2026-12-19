// Offline prototype of the server-side design step. The caller owns the task
// lock, persistence and image service. No project tools run in this step.
import { randomUUID } from 'node:crypto';

export function newRound({ publicBrief, directions, mobile = false }) {
  if (!publicBrief?.trim() || !Array.isArray(directions) || directions.length < 2 ||
      directions.length > 3 || directions.some(d => !d.name?.trim() || !d.layout?.trim()) ||
      new Set(directions.map(d => d.layout.trim())).size !== directions.length) {
    throw new Error('Expected a public brief and two or three distinct layouts');
  }
  return {
    id: randomUUID(), status: 'drafting', publicBrief,
    size: mobile ? '900x1600' : '1440x900',
    choices: directions.map(({ name, layout }) => ({
      id: randomUUID(), name, layout, status: 'pending',
    })),
  };
}

// Claim one slot before calling the provider. Persist the claim first. A
// request with an unknown outcome stays in flight until it is reconciled.
export function nextImage(round) {
  if (round.status !== 'drafting' || round.choices.some(c => c.status === 'inflight')) return;
  const choice = round.choices.find(c => c.status === 'pending');
  if (!choice) return;
  choice.status = 'inflight';
  choice.requestId = randomUUID();
  return {
    roundId: round.id, requestId: choice.requestId, purpose: 'design_mockup',
    body: {
      model: 'qwen-image-2.1-turbo', n: 1, size: round.size, response_format: 'b64_json',
      prompt: [
        '绘制一张可实现的中文网页首屏设计稿，正视、满幅、单个页面。不要设备外框、浏览器栏、拼贴或设计标注。',
        '保持给定的内容、金额与操作，控件和中文清晰可读。不要增加商品或虚构功能。',
        round.publicBrief, choice.name, choice.layout,
      ].join('\n'),
    },
  };
}

// Supply only a platform-issued image reference or a confirmed failure.
export function finishImage(round, { roundId, requestId, imageId, failed = false }) {
  if (round.status !== 'drafting' || round.id !== roundId) return false;
  const choice = round.choices.find(c => c.status === 'inflight' && c.requestId === requestId);
  if (!choice) return false;
  if (failed) choice.status = 'failed';
  else {
    if (typeof imageId !== 'string' || !/^img_[a-zA-Z0-9_-]+$/.test(imageId)) {
      throw new Error('Expected a stored image reference');
    }
    choice.imageId = imageId;
    choice.status = 'ready';
  }
  if (!round.choices.some(c => c.status === 'pending')) round.status = 'waiting';
  return true;
}

export function retryMissing(round) {
  if (round.status !== 'waiting' || !round.choices.some(c => c.status === 'failed')) return false;
  for (const c of round.choices) if (c.status === 'failed') c.status = 'pending';
  round.status = 'drafting';
  return true;
}

export function choose(round, { roundId, choiceId, feedback = '' }) {
  if (round.id !== roundId || round.status !== 'waiting') return;
  const choice = round.choices.find(c => c.id === choiceId && c.status === 'ready');
  if (!choice) return;
  round.status = 'selected';
  round.selected = { choiceId, imageId: choice.imageId, layout: choice.layout, feedback };
  // Only the active task's first accepted selection can start implementation.
  // Original product facts and checks come from the task, never from OCR.
  return { ...round.selected };
}
