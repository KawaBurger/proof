import type { StreamFn } from '@earendil-works/pi-agent-core';
import { openVerifier, verifierReady, VerifierError, type Session } from '../verifier/index.js';
import { navigator, planner, type Decide, type SessionContext } from './agent.js';
import { compare, compareReadout, numericExpected } from './checks.js';
import type { EvidenceStore } from './evidence.js';
import {
  functionalJudge,
  canShareState,
  canShareActions,
  judgeWithRetry,
  type FunctionJudge,
  type DeferredCheck,
} from './functional.js';
import { privateReadoutText, readoutLocator } from './readout.js';
import { navigate, perCheck, perRecording, type Trace } from './navigation.js';
import type { Attempt, Check, Step, StepIssue } from './types.js';
import { visualJudge } from './visual-agent.js';
import { evaluateVisual, type VisualJudge, type VisualPlan } from './visual.js';

export type Acceptance = {
  ready: typeof verifierReady;
  open: typeof openVerifier;
  plan: ReturnType<typeof planner> | undefined;
  decide: Decide | undefined;
  captureVisual?: boolean;
  judge?: VisualJudge;
  judgeFunction?: FunctionJudge;
  locate?: ReturnType<typeof readoutLocator>;
};
export function acceptance(provider?: StreamFn, vision?: StreamFn): Acceptance {
  return {
    ready: verifierReady,
    open: openVerifier,
    plan: provider && planner(provider),
    decide: provider && navigator(provider),
    captureVisual: true,
    judge: vision && visualJudge(vision),
    judgeFunction: vision && functionalJudge(vision),
    locate: vision && readoutLocator(vision),
  };
}
export type ReviewInput = SessionContext & {
  engine: Acceptance;
  evidence: EvidenceStore;
  progress: (message: string) => Promise<void>;
  build: { id: string; digest: string };
  checks: Check[];
  html: string;
  sample: boolean;
  visual?: VisualPlan;
};

const scripted: Decide = async (check, page) => {
  const label = ['增加燕麦拿铁', '增加冰美式', '减少冰美式'][Number(check.id.slice(1)) - 1];
  const button = page.controls.find((c) => c.name === label && c.role === 'button');
  if (!button) throw new Error('missing');
  return { action: { kind: 'click', id: button.id }, more: false };
};
const diagnostics: Record<StepIssue, string> = {
  target: '未能找到或操作所需控件，未完成这项检查。',
  action_limit: `已达到操作上限（单项 ${perCheck} 步，整轮 ${perRecording} 步），检查尚未完成。`,
  navigation: '操作模型未能给出可执行的下一步。',
  judgment_invalid: 'AI 返回的判定格式不符合要求，无法核对结果。',
  judgment_error: '功能判定服务未能完成本次请求。',
  privacy: '为保护隐私，本步无法完成判定。',
  evidence: '缺少完整证据或观察结果与判定矛盾，暂时无法确认。',
  budget: '模型调用额度不足或已暂停，验收未完成。',
  timeout: '本次验收请求超时，未取得完整结果。',
};

function markUnknown(step: Step, issue: StepIssue) {
  step.status = 'unverified';
  step.issue = issue;
  step.actual = diagnostics[issue];
}

const noEvidence = (input: ReviewInput, note: string, steps: Step[] = []): Attempt => ({
  buildId: input.build.id,
  digest: input.build.digest,
  status: 'unverified',
  steps,
  video: null,
  durationMs: 0,
  note,
});
type Readouts = Map<string, { fingerprint: string; actual?: string }>;
// Re-read immutable media instead of keeping all full-resolution screenshots
// in memory. No state snapshots or raw transcripts go into the public report.
async function readFrame(store: EvidenceStore, digest: string | null) {
  if (!digest) throw new Error('Missing screenshot');
  const media = await store.read(digest);
  if (media.type !== 'image/png') throw new Error('Missing screenshot');
  return media.bytes;
}

async function verifyEvidence(store: EvidenceStore, video: string, steps: Step[], pending: DeferredCheck[]) {
  if ((await store.read(video)).type !== 'video/webm') throw new Error('Missing recording');
  const frames = new Set([
    ...steps.map((s) => s.screenshot),
    ...pending.flatMap((p) => [p.before.digest, p.after.digest]),
  ]);
  for (const digest of frames) await readFrame(store, digest);
}

async function evaluateChecks(
  input: ReviewInput,
  pending: DeferredCheck[],
  judge: FunctionJudge,
  budgetStopped: boolean,
) {
  const { signal, evidence, progress } = input;
  for (const [i, pair] of pending.entries()) {
    signal.throwIfAborted();
    const { check, actions, step, before, after } = pair;
    if (budgetStopped) {
      markUnknown(step, 'budget');
      continue;
    }
    await progress(
      '正在对照操作前后的截图和控件状态，AI 判定 ' + (i + 1) + '/' + pending.length + ' · ' + check.action,
    );
    const result = await judgeWithRetry(
      judge,
      {
        check,
        actions,
        before: { observation: before.observation, screenshot: await readFrame(evidence, before.digest) },
        after: { observation: after.observation, screenshot: await readFrame(evidence, after.digest) },
      },
      input,
      async () => {
        step.retries = (step.retries ?? 0) + 1;
        await progress('本次未取得有效判定，正在用同一组截图和页面状态重试一次 · ' + check.action);
      },
    );
    if ('issue' in result) {
      markUnknown(step, result.issue);
      budgetStopped = result.issue === 'budget';
      continue;
    }
    const { finding } = result;
    step.status = finding.status;
    step.actual = finding.actual;
    step.judgment = { before: before.digest, after: after.digest, reason: finding.reason };
  }
}

async function runSession(
  input: ReviewInput,
  session: Session,
  trace: Trace,
  readouts: Readouts,
  recording: { verified: boolean; budgetStopped: boolean },
): Promise<Attempt> {
  const { signal, checks, evidence, engine, progress, build } = input;
  const decide = input.sample ? scripted : engine.decide;
  const steps: Step[] = [];
  const judge = input.sample ? undefined : engine.judgeFunction;
  const pending: DeferredCheck[] = [];
  const privateRequest = privateReadoutText((input.visual?.prompt ?? '').normalize('NFKC'));
  let page = await session.observe();
  const navigation = { cursor: 0, trace };
  let interaction: string | undefined;
  let enteredData = false;
  for (const check of checks) {
    signal.throwIfAborted();
    const start = judge && session.checkpoint ? await session.checkpoint() : undefined;
    if (start) page = start.observation;
    const before = page.text;
    await progress('正在验收 ' + (steps.length + 1) + '/' + checks.length + ' · ' + check.action);
    const {
      captured,
      actions,
      atMs,
      issue,
      retries,
      page: nextPage,
    } = await navigate({
      session,
      check,
      page,
      decide,
      navigation,
      ctx: input,
      progress,
      start,
    });
    if (issue === 'budget') recording.budgetStopped = true;
    page = nextPage;
    enteredData ||= actions.some((a) => a.kind === 'fill' || a.kind === 'press');
    const recovery = { ...(issue && { issue }), ...(retries && { retries }) };
    const screenshot = await evidence.save(captured.screenshot, 'image/png');
    if (!enteredData && !captured.sensitive && !issue) interaction = screenshot;
    // Collect the whole interaction before judging. An unreadable value
    // must not prevent us from actually trying the next control.
    if (judge) {
      const step: Step = {
        checkId: check.id,
        action: check.action,
        expected: check.expected,
        status: 'unverified',
        actual: issue ? diagnostics[issue] : diagnostics.evidence,
        ...recovery,
        atMs,
        screenshot,
      };
      steps.push(step);
      if (issue) break;
      const end = await session.checkpoint?.();
      if (!start || !end || start.observation.text.length >= 16000 || end.observation.text.length >= 16000) {
        markUnknown(step, 'evidence');
        continue;
      }
      page = end.observation;
      if (
        privateRequest ||
        !canShareState(start) ||
        !canShareState(end) ||
        !canShareActions(check, actions)
      ) {
        markUnknown(step, 'privacy');
        continue;
      }
      pending.push({
        check,
        step,
        actions,
        before: {
          observation: start.observation,
          digest: await evidence.save(start.screenshot, 'image/png'),
        },
        after: { observation: end.observation, digest: await evidence.save(end.screenshot, 'image/png') },
      });
      step.actual = '录制完成后才能核对本步结果';
      continue;
    }
    let verdict = issue
      ? { actual: diagnostics[issue], status: 'unverified' as const }
      : compare(check, before, page.text);
    if (
      verdict.status === 'unverified' &&
      !issue &&
      !input.sample &&
      !enteredData &&
      !captured.sensitive &&
      engine.locate &&
      numericExpected(check) !== undefined &&
      !privateReadoutText(input.visual?.prompt ?? '')
    ) {
      // At most one paid location attempt per check, including media retries.
      // Never reuse the answer for a changed screenshot or browser observation.
      const fingerprint = JSON.stringify([screenshot, page]);
      let entry = readouts.get(check.id);
      if (!entry) {
        entry = { fingerprint };
        readouts.set(check.id, entry);
        await progress('正在结合截图定位「' + check.target + '」的页面读数。');
        try {
          const image = await evidence.read(screenshot);
          if (image.type === 'image/png')
            entry.actual = await engine.locate(check.target, page, image.bytes, input);
        } catch {
          signal.throwIfAborted();
          // An unavailable or inconclusive locator is not a product failure.
        }
      }
      if (entry.fingerprint === fingerprint && entry.actual !== undefined)
        verdict = compareReadout(check, entry.actual);
    }
    steps.push({
      checkId: check.id,
      action: check.action,
      expected: check.expected,
      ...verdict,
      ...recovery,
      atMs,
      screenshot,
    });
    // Later actions assume the preceding state; losing that state must not
    // turn a missing control into a false business failure.
    if (verdict.status === 'unverified') break;
  }
  // Take fresh, fixed-size first screens in the same isolated worker. Defer
  // the visual design review until the functional video is persisted.
  const visual = input.visual;
  if (visual) await progress('正在检查桌面和手机首屏的布局、配图与操作区域。');
  const captures = visual ? await session.visual?.().catch(() => []) : undefined;
  try {
    const clip = await session.finish();
    signal.throwIfAborted();
    if (!clip.durationMs || steps.some((s) => s.atMs >= clip.durationMs)) throw new Error('Invalid time');
    const video = await evidence.save(clip.video, 'video/webm');
    await verifyEvidence(evidence, video, steps, pending);
    // Media retries are allowed only before the first paid verdict. The
    // functional model never gets the unmasked recording or action still.
    recording.verified = true;
    if (judge) await evaluateChecks(input, pending, judge, recording.budgetStopped);
    recording.budgetStopped ||= steps.some((step) => step.issue === 'budget');
    const result = visual
      ? await evaluateVisual(
          visual,
          captures ?? [],
          interaction,
          evidence,
          recording.budgetStopped ? undefined : engine.judge,
          input,
        )
      : undefined;
    if (recording.budgetStopped && result?.status === 'unverified')
      result.note = '模型调用额度不足或已暂停，未完成视觉判定。';
    if (result || pending.length) {
      try {
        signal.throwIfAborted();
        await verifyEvidence(evidence, video, steps, pending);
      } catch {
        signal.throwIfAborted();
        return {
          ...noEvidence(input, '复核时录像或截图已不完整，无法确认本次验收。', steps),
          ...(result && { visual: result }),
        };
      }
    }
    // A confirmed defect can be repaired even if another check was
    // inconclusive. An incomplete visual review cannot supply repair hints.
    if (result?.status === 'unverified') result.issues = [];
    const failed = steps.some((s) => s.status === 'failed');
    const unknown = steps.some((s) => s.status === 'unverified');
    const blocked = steps.find((step) => step.issue);
    const status: Attempt['status'] =
      failed || result?.status === 'failed'
        ? 'failed'
        : unknown || result?.status === 'unverified'
          ? 'unverified'
          : 'passed';
    return {
      buildId: build.id,
      digest: build.digest,
      status,
      steps,
      video,
      durationMs: clip.durationMs,
      ...(result && { visual: result }),
      note:
        status === 'unverified' && blocked
          ? '第 ' + (steps.indexOf(blocked) + 1) + ' 项未验证。' + blocked.actual + '已保留试用稿。'
          : result?.status === 'unverified' && failed
            ? '功能结果与预期不符，视觉检查未完成。'
            : result?.status === 'failed' && unknown
              ? '已确认影响使用的视觉问题，部分功能尚未核实。'
              : result?.status === 'unverified'
                ? result.note
                : status === 'failed' && result?.status === 'failed'
                  ? '存在影响使用的视觉问题，已保留截图。'
                  : status === 'passed' && result?.status === 'warning'
                    ? '功能检查通过，另有视觉建议供参考。'
                    : status === 'passed'
                      ? '本次所列检查均符合预期。'
                      : status === 'failed'
                        ? '实际结果与预期不符。'
                        : '未能核对全部结果，保留试用稿。',
    };
  } catch {
    signal.throwIfAborted();
    return noEvidence(
      input,
      recording.verified ? '复核时录像或截图已不完整，无法确认本次验收。' : '录像不完整，无法确认本次验收。',
      steps,
    );
  }
}

export async function review(input: ReviewInput): Promise<Attempt> {
  const { engine, html, signal } = input;
  signal.throwIfAborted();
  if (!(await engine.ready())) return noEvidence(input, '独立验收浏览器未就绪，当前仅可试用。');
  const trace: Trace = [];
  const readouts: Readouts = new Map();
  let last: Attempt | undefined;
  for (let n = 0; n < 2; n++) {
    signal.throwIfAborted();
    const recording = { verified: false, budgetStopped: false };
    let session: Session | undefined;
    try {
      session = await engine.open(html, signal);
      last = await runSession(input, session, trace, readouts, recording);
      if (recording.verified || recording.budgetStopped) return last;
    } catch (error) {
      signal.throwIfAborted();
      if (recording.budgetStopped) return noEvidence(input, diagnostics.budget);
      if (error instanceof VerifierError && error.code === 'limit')
        return noEvidence(input, '验收浏览器达到操作或时间上限，已停止本轮检查并保留试用稿。');
      last = noEvidence(input, '验收浏览器中断，未获得可回放的证据。');
      if (recording.verified) return last;
    } finally {
      await session?.close().catch(() => {});
    }
    if (!n) await input.progress('录像或截图不完整，正在用同一份试用稿重新录制。');
  }
  return last!;
}
