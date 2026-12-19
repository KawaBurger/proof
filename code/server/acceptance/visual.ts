import { z } from 'zod';
import { containsProviderKey } from '../credentials.js';
import { processImage } from '../images/codec.js';
import type { VisualCapture } from '../verifier/index.js';
import type { EvidenceStore } from './evidence.js';
import type { SessionContext } from './agent.js';
import type { Attempt, VisualIssue, VisualReport, VisualView } from './types.js';
import type { visualJudge } from './visual-agent.js';

export type VisualJudge = ReturnType<typeof visualJudge>;
export type VisualPlan = {
  mode: VisualReport['mode'];
  prompt: string;
  reference?: () => Promise<Buffer | undefined>;
};

// Escalate uncertain edits to full review. A numeric business change can use
// local checks only if the actual patch also leaves style and layout intact.
export function visualMode(prompt: string, before: Record<string, string>, after: Record<string, string>) {
  if (
    !Object.keys(before).length ||
    !/价格|单价|售价|金额|元|优惠|折扣|满减|数量|上限|下限|步长|price|discount/i.test(prompt)
  )
    return 'full';
  if (
    /布局|样式|字号|宽度|大小|排版|颜色|图片|配图|移动端|手机|位置|重绘|设计|主题|配色|样貌|风格/.test(prompt)
  )
    return 'full';
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const prev = before[name],
      next = after[name];
    if (prev === next) continue;
    if (
      !prev ||
      !next ||
      name.endsWith('.css') ||
      prev.replace(/\d+(?:\.\d+)?/g, '#') !== next.replace(/\d+(?:\.\d+)?/g, '#')
    )
      return 'full';
    // Changes to image digests or embedded presentation need the visual model.
    const lines = prev.split('\n');
    if (
      next
        .split('\n')
        .some(
          (line, i) =>
            line !== lines[i] &&
            /proof-image:|style\s*=|className\s*=|px\b|\b(?:height|width|fontSize|gridTemplate|padding|margin)\b/i.test(
              line,
            ),
        )
    )
      return 'full';
  }
  return 'basic';
}

const unit = z.number().int().min(0).max(1000);
const box = z
  .strictObject({ x: unit, y: unit, w: unit.positive(), h: unit.positive() })
  .refine((b) => b.x + b.w <= 1000 && b.y + b.h <= 1000);
const view = z.enum(['desktop', 'mobile', 'interaction']);
const issue = z.strictObject({
  view,
  kind: z.enum([
    'overflow',
    'missing_image',
    'blocked_control',
    'blank',
    'wrong_image',
    'clipped',
    'design',
    'other',
  ]),
  severity: z.enum(['blocking', 'advice']),
  detail: z.string().trim().min(1).max(500),
  box: box.optional(),
});
const visualSchema = z.strictObject({
  mode: z.enum(['basic', 'full']),
  status: z.enum(['passed', 'failed', 'warning', 'unverified']),
  frames: z.array(z.strictObject({ view, screenshot: z.string().regex(/^[0-9a-f]{64}$/) })).max(3),
  issues: z.array(issue).max(32),
  note: z.string().max(500),
  needsArtwork: z.boolean().optional(),
});
const outcome = (issues: VisualIssue[]) =>
  issues.some((i) => i.severity === 'blocking') ? 'failed' : issues.length ? 'warning' : 'passed';

function sameRegion(a: VisualIssue, b: VisualIssue) {
  if (a.kind !== b.kind || a.view !== b.view) return false;
  if (!a.box || !b.box) return a.kind === 'blank' || a.detail === b.detail;
  const p = a.box,
    q = b.box;
  const w = Math.max(0, Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x));
  const h = Math.max(0, Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y));
  return w * h >= 0.5 * Math.min(p.w * p.h, q.w * q.h);
}

// The same boundary guards stored evidence, retries and version issuance.
// Historical reports without a visual phase keep their original contract.
export function validVisual(attempt: Attempt) {
  if (attempt.visual === undefined) return true;
  const checked = visualSchema.safeParse(attempt.visual);
  if (!checked.success) return false;
  const v = checked.data;
  const views = new Set(v.frames.map((f) => f.view));
  if (
    views.size !== v.frames.length ||
    v.frames.some(
      (f) => f.view === 'interaction' && !attempt.steps.some((s) => s.screenshot === f.screenshot),
    ) ||
    v.issues.some(
      (i) => !views.has(i.view) || (i.severity === 'blocking' && ['design', 'other'].includes(i.kind)),
    )
  )
    return false;
  if (v.status === 'unverified')
    return (
      attempt.status === 'unverified' ||
      (attempt.status === 'failed' && attempt.steps.some((s) => s.status === 'failed'))
    );
  return views.has('desktop') && views.has('mobile') && v.status === outcome(v.issues);
}

export async function evaluateVisual(
  plan: VisualPlan,
  captures: VisualCapture[],
  interaction: string | undefined,
  evidence: EvidenceStore,
  judge: VisualJudge | undefined,
  ctx: SessionContext,
): Promise<VisualReport> {
  const frames: VisualReport['frames'] = [];
  const issues: VisualIssue[] = [];
  const { mode } = plan;
  const unknown = (note: string): VisualReport => ({ mode, status: 'unverified', frames, issues, note });
  try {
    ctx.signal.throwIfAborted();
    if (captures.length !== 2 || captures[0].view !== 'desktop' || captures[1].view !== 'mobile')
      return unknown('未取得完整的桌面和手机截图，无法确认视觉结果。');
    for (const shot of captures) {
      const screenshot = await evidence.save(shot.screenshot, 'image/png');
      frames.push({ view: shot.view, screenshot });
      for (const finding of shot.issues) {
        // A broken decorative image or extra width alone needn't block a task.
        issues.push({
          ...finding,
          view: shot.view,
          severity: ['overflow', 'missing_image'].includes(finding.kind) ? 'advice' : 'blocking',
        });
      }
    }
    if (mode === 'full' && interaction) frames.push({ view: 'interaction', screenshot: interaction });
    const readFrame = async (digest: string) => {
      const media = await evidence.read(digest);
      if (media.type !== 'image/png') throw new Error('missing image');
      return media.bytes;
    };
    const privateContent =
      captures.some((s) => s.sensitive) ||
      containsProviderKey(plan.prompt) ||
      /[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:^|\D)1[3-9]\d{9}(?!\d)/i.test(plan.prompt);
    const inputs: { view: VisualView; bytes: Buffer }[] = [];
    for (const frame of frames) {
      const png = await readFrame(frame.screenshot);
      if (mode === 'full' && !privateContent)
        inputs.push({ view: frame.view, bytes: (await processImage(png, ctx.signal)).bytes });
    }
    if (mode === 'full') {
      if (privateContent) return unknown('检测到可能含隐私的内容，未向视觉模型发送截图。');
      if (!judge) return unknown('视觉模型未就绪，已保留两种尺寸的截图。');
      const reference = await plan.reference?.();
      ctx.signal.throwIfAborted();
      const result = await judge({ prompt: plan.prompt, frames: inputs, reference }, ctx);
      for (const candidate of z.array(issue).max(12).parse(result)) {
        if (!frames.some((f) => f.view === candidate.view) || containsProviderKey(candidate.detail))
          return unknown('视觉意见缺少对应截图，无法确认。');
        if (['design', 'other'].includes(candidate.kind) || !candidate.box) candidate.severity = 'advice';
        // Prefer a browser measurement when the judge flags the same region.
        const measured = issues.find((i) => sameRegion(i, candidate));
        if (!measured) issues.push(candidate);
        else if (candidate.severity === 'blocking' && measured.severity === 'advice')
          Object.assign(measured, candidate);
      }
    }
    for (const frame of frames) await readFrame(frame.screenshot);
    ctx.signal.throwIfAborted();
    return {
      mode,
      status: outcome(issues),
      frames,
      issues,
      note:
        mode === 'basic'
          ? '已检查桌面和手机首屏的布局、图片与控件，未调用视觉模型。'
          : '已检查桌面和手机首屏' + (interaction ? '及操作后的画面' : '') + '。',
    };
  } catch {
    ctx.signal.throwIfAborted();
    return unknown('视觉检查没有完成，已保留可用的截图和功能结果。');
  }
}
