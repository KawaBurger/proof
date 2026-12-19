import { createHash } from 'node:crypto';
import { GenerationError } from '../agent/provider.js';
import { BudgetError } from '../budget.js';
import {
  VerifierError,
  type Action,
  type Checkpoint,
  type Observation,
  type Session,
} from '../verifier/index.js';
import type { Decide, SessionContext } from './agent.js';
import type { Interaction } from './functional.js';
import type { Check, StepIssue } from './types.js';

// A decision can dispatch at most one browser action. A miss still spends a
// decision. The per-recording limit must not exceed the worker's act() limit.
export const perCheck = 12;
export const perRecording = 40;
const maxRetries = 2;

export class InvalidDecision extends GenerationError {}
export type Guidance = {
  remaining: number;
  recovery?: { reason: string; kind?: Action['kind']; id?: string };
};
type Choice = Awaited<ReturnType<Decide>>;
type Frame = Awaited<ReturnType<Session['act']>>;
export type Trace = { fingerprint: string; choice: Choice }[];
type Navigation = { cursor: number; trace: Trace; last?: Frame };
type Issue = Extract<StepIssue, 'target' | 'action_limit' | 'navigation' | 'budget' | 'timeout'>;
type Input = {
  check: Check;
  page: Observation;
  start?: Checkpoint;
  session: Pick<Session, 'observe' | 'act'>;
  decide?: Decide;
  navigation: Navigation;
  ctx: SessionContext;
  progress: (message: string) => Promise<void>;
};

function targetFor(page: Observation, action: Action) {
  if (action.kind === 'observe') return;
  const control = page.controls.find((c) => c.id === action.id);
  // Filling a button is a common mistake with click-to-edit fields. Let the
  // operator replan before a non-editable Playwright target aborts the session.
  if (!control || (action.kind === 'fill' && control.role === 'button')) throw new VerifierError('target');
  return control;
}

export async function navigate({ check, page, start, session, decide, navigation, ctx, progress }: Input) {
  const { signal } = ctx;
  const { trace } = navigation;
  const actions: Interaction[] = [];
  const previous: string[] = [];
  let captured: Frame | undefined;
  let atMs: number | undefined;
  let retries = 0;
  let recovery: Guidance['recovery'];
  let issue: Issue | undefined;
  signal.throwIfAborted();
  for (let step = 0; ; step++) {
    const remaining = Math.min(perCheck - step, perRecording - navigation.cursor);
    if (remaining <= 0) {
      issue = 'action_limit';
      break;
    }
    if (!decide) {
      issue = 'navigation';
      break;
    }
    signal.throwIfAborted();
    const index = navigation.cursor++;
    const guidance = { remaining, recovery };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([check.id, page, previous, guidance]))
      .digest('hex');
    const cached = trace[index];
    // Never rejoin a stale path after an earlier observation or action changed.
    if (cached?.fingerprint !== fingerprint) trace.length = index;
    let action: Action | undefined;
    try {
      const choice =
        cached?.fingerprint === fingerprint
          ? cached.choice
          : await decide(check, page, [...previous], ctx, guidance);
      signal.throwIfAborted();
      action = choice.action;
      const control = targetFor(page, action);
      captured = await session.act(action);
      signal.throwIfAborted();
      navigation.last = captured;
      trace[index] = { fingerprint, choice };
      atMs ??= captured.atMs;
      actions.push({ ...action, name: control?.name });
      previous.push([action.kind, control?.name, action.value].filter(Boolean).join(' ').slice(0, 220));
      page = captured.observation;
      recovery = undefined;
      if (!choice.more) break;
    } catch (error) {
      signal.throwIfAborted();
      trace.length = index;
      if (error instanceof BudgetError) {
        issue = 'budget';
        break;
      }
      if (error instanceof Error && error.name === 'TimeoutError') {
        issue = 'timeout';
        break;
      }
      if (error instanceof VerifierError && error.code !== 'target') throw error;
      const target =
        error instanceof VerifierError || (error instanceof Error && error.message === 'missing');
      const recoverable = target || error instanceof InvalidDecision;
      if (!recoverable || retries === maxRetries || remaining === 1) {
        issue = recoverable && remaining === 1 ? 'action_limit' : target ? 'target' : 'navigation';
        break;
      }
      page = await session.observe();
      signal.throwIfAborted();
      recovery = {
        reason: target
          ? '未找到可操作的目标，或该控件不支持此操作。请根据更新的控件和已完成动作调整下一步。'
          : '上次没有提供有效的浏览器操作。请根据更新的控件选择一个动作。',
        kind: action?.kind,
        id: action?.id,
      };
      retries++;
      await progress(
        (target ? '控件操作未完成' : '未收到有效操作') +
          '，已重新观察页面，正在调整操作（' +
          retries +
          '/' +
          maxRetries +
          '）。',
      );
    }
  }
  // A failed or exhausted check may have no successful actions. Prefer the
  // existing masked frame and a valid recording timestamp over an extra act.
  if (!captured) {
    if (start) captured = { ...start, atMs: navigation.last?.atMs ?? 0 };
    else if (navigation.cursor < perRecording) captured = await session.act({ kind: 'observe' });
    else if (navigation.last) captured = navigation.last;
    else throw new VerifierError('limit');
  }
  return { captured, actions, page, atMs: atMs ?? captured.atMs, issue, retries };
}
