import { useEffect, useRef, useState } from 'react';
import type { Attempt, Check, Step, Verdict } from '../server/acceptance/types.js';
import type { Access, Project, ReviewAction } from './client.js';
import { Dialog, Icon, useMedia } from './ui.js';
import { EvidenceFrame, VisualSummary, visualStatus } from './visual.js';

export type Build = Project['builds'][number];
export type Job = Project['runs'][number];
export type Replay = { runId: string; buildId: string; digest: string; step: number | null };
export type Watch = (run: Job, attempt: Attempt, step?: number) => void;
export const sheet = (index: number) => String(index + 1).padStart(2, '0');
export const title = (build: Build, index: number) =>
  build.version ? 'V' + build.version : '试用稿 ' + sheet(index);
export const verdicts: Record<Verdict, string> = { passed: '已通过', failed: '未通过', unverified: '未验证' };

export function reportFor(run: Job | undefined, build?: Build) {
  if (!run || !build || build.runId !== run.id) return;
  return run.attempts.find((a) => a.buildId === build.id && a.digest === build.digest);
}

// A fresh recording can belong to a separate build even when the accepted
// source stays in place. Keep the evidence ID distinct from the ID we submit.
export function workingReview(data?: Pick<Project, 'workingBuildId' | 'builds' | 'runs'>) {
  const base = data?.builds.find((b) => b.id === data.workingBuildId);
  if (!data || !base?.snapshotId) return;
  for (let i = data.runs.length - 1; i >= 0; i--) {
    const run = data.runs[i];
    if (run.status !== 'succeeded' || !run.checks.length) continue;
    if (run.id !== base.runId && !(run.action && run.baseBuildId === base.id)) continue;
    const report = run.attempts.at(-1);
    if (!report || report.digest !== base.digest) continue;
    const build = data.builds.find((b) => b.id === report.buildId && b.runId === run.id);
    if (!build || build.snapshotId !== base.snapshotId || build.digest !== base.digest) continue;
    if (run.id === base.runId && build.id !== base.id) continue;
    return { base, build, run, report };
  }
}
export type ReviewControls = NonNullable<ReturnType<typeof workingReview>> & {
  start?: (action: ReviewAction) => void;
  disabled: boolean;
};

function hasJudgment(step: Step): step is Step & { judgment: NonNullable<Step['judgment']> } {
  const pair = step.judgment;
  return !!(pair?.reason?.trim() && /^[a-f0-9]{64}$/.test(pair.before) && /^[a-f0-9]{64}$/.test(pair.after));
}

function verdict(run: Job, report: Attempt): Verdict {
  if (report.status !== 'passed') return report.status;
  if (report.visual) {
    const interaction = report.visual.frames.find((frame) => frame.view === 'interaction');
    if (interaction && !report.steps.some((step) => step.screenshot === interaction.screenshot))
      return 'unverified';
    const visual = visualStatus(report.visual);
    if (visual === 'failed' || visual === 'unverified') return visual;
  }
  // A pass requires evidence for every frozen check on this same attempt.
  return report.video &&
    report.durationMs > 0 &&
    run.checks.length > 0 &&
    run.checks.length === report.steps.length &&
    run.checks.every((check, i) => {
      const step = report.steps[i];
      return (
        step.checkId === check.id &&
        step.expected === check.expected &&
        step.status === 'passed' &&
        step.screenshot &&
        (!step.judgment || hasJudgment(step)) &&
        step.atMs >= 0 &&
        step.atMs <= report.durationMs
      );
    })
    ? 'passed'
    : 'unverified';
}

export function statusFor(run: Job | undefined, build?: Build) {
  const report = reportFor(run, build);
  const result = report && run ? verdict(run, report) : undefined;
  if (result === 'failed') return '未通过';
  if (result === 'unverified') return '未验证';
  if (run?.status === 'running' && run.id === build?.runId && run.checks.length) return '验收中';
  if (
    result === 'passed' &&
    run?.status === 'succeeded' &&
    (build?.version || (run.action && run.baseBuildId && run.attempts.at(-1) === report))
  )
    return '已通过';
  return run?.checks.length ? '未验证' : '尚未自动验收';
}

// The last exchange can be an answer, a question, or a stopped run. In each
// case, the last usable preview still belongs to a different exchange.
export function jobStatus(run?: Job, latest?: Build) {
  if (!run) return '等待制作';
  if (run.status === 'waiting' && run.design?.status === 'waiting') return '等你选稿';
  if (run.status === 'running' && run.design?.status === 'drawing') return '正在出稿';
  if (run.status === 'waiting') return '等你回复';
  if (run.status === 'cancelled') return '已停止';
  if (run.status === 'failed' || run.status === 'interrupted') return '制作中断';
  const current = latest?.runId === run.id ? latest : undefined;
  if (run.status === 'running') {
    if (!current) return run.action === 'repair' ? '正在复查原稿' : run.action ? '正在重新验收' : '正在制作';
    const report = reportFor(run, current);
    if (report?.status === 'failed' && run.action !== 'recheck') return '修复中';
    if (report) return '正在保存';
    if (run.attempts.length) return '正在复验';
    return run.action === 'repair' ? '正在复查原稿' : '正在验收';
  }
  if (!current) return '已回复';
  const result = statusFor(run, current);
  if (result === '已通过') return '验收通过';
  if (result === '未通过') return '发现问题';
  if (result === '未验证') return '待验证';
  return '可以试用';
}

export function clock(ms: number) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
}
export function seekSeconds(atMs: number, duration: number) {
  const end = Number.isFinite(duration) ? Math.max(0, duration - 0.05) : Infinity;
  return Math.max(0, Math.min(atMs / 1000, end));
}

function mark(status: Verdict) {
  return (
    <span className={'mark ' + status} role="img" aria-label={verdicts[status]}>
      <Icon name={status === 'passed' ? 'check' : status === 'failed' ? 'close' : 'info'} />
    </span>
  );
}

// The verifier's "amount" comparator covers every numeric result, including
// counts, scores and percentages. Only an explicit price label implies yuan.
function yuanLabel(target: string) {
  const label = target.normalize('NFKC').replace(/[\s:]+$/u, '');
  if (/[€$£%]|美元|欧元|港币|日元|USD|EUR|HKD|JPY/i.test(label)) return false;
  return /(?:应付|实付|待付|应收|实收|原价|单价|售价|总价|价格|金额|价款|费用|订单总额|优惠额|人民币)(?:合计|总计|总额|金额)?$|(?:¥|\(元\)|CNY|RMB)$/i.test(
    label,
  );
}
function measured(check: Check | undefined, value: string) {
  if (!value) return '未读到';
  if (check?.comparison === 'amount' && yuanLabel(check.target) && /^-?\d+(\.\d+)?$/.test(value))
    return '¥' + value;
  return value;
}
function expected(check: Check | undefined, value: string) {
  return check?.comparison === 'absent' ? '不再显示「' + value + '」' : measured(check, value);
}
const issueLabels: Record<NonNullable<Step['issue']>, string> = {
  target: '控件定位失败',
  action_limit: '操作次数受限',
  navigation: '操作中断',
  judgment_invalid: '判定无效',
  judgment_error: '判定异常',
  privacy: '隐私保护',
  evidence: '证据不足',
  budget: '预算限制',
  timeout: '验收超时',
};
function StepReading({ check, step, previous }: { check?: Check; step: Step; previous?: Attempt }) {
  const retry = step.retries && step.retries > 0 ? ' · 验收重试 ' + step.retries + ' 次' : '';
  const goal = '预期 ' + expected(check, step.expected);
  // An interrupted check has an explanation, not a measured business result.
  if (step.status === 'unverified' && step.issue) {
    return (
      <>
        <small>{goal}</small>
        <small className="unverified">
          <strong>{issueLabels[step.issue] ?? '验收中断'}</strong>
          {retry}
          {step.actual && ' · ' + step.actual}
        </small>
      </>
    );
  }
  const old = previous?.steps.find((s) => s.checkId === step.checkId && s.status === 'failed');
  const diff = old && step.status === 'passed' ? ' · 修复前 ' + measured(check, old.actual) : '';
  return <small>{goal + ' · 实测 ' + measured(check, step.actual) + diff + retry}</small>;
}

function resultCounts(run: Job, report: Attempt) {
  const passed = report.steps.filter((s) => s.status === 'passed').length;
  const failed = report.steps.filter((s) => s.status === 'failed').length;
  const unknown = report.steps.length - passed - failed;
  const skipped = run.checks.length - report.steps.length;
  if (!unknown && !skipped && report.steps.length) return passed + ' / ' + report.steps.length + ' 项通过';
  return (
    [
      passed && passed + ' 项通过',
      failed && failed + ' 项未通过',
      unknown && unknown + ' 项未验证',
      skipped > 0 && skipped + ' 项未执行',
    ]
      .filter(Boolean)
      .join(' · ') || '暂无步骤记录'
  );
}

function SkippedChecks({ run, report }: { run: Job; report: Attempt }) {
  return run.checks
    .filter((c) => !report.steps.some((s) => s.checkId === c.id))
    .map((c) => (
      <div key={c.id} className="skipped">
        <span className="mark" aria-hidden="true" />
        <span>
          {c.action}
          <small>预期 {expected(c, c.expected)}</small>
        </span>
        <small>未执行</small>
      </div>
    ));
}

function Judgment({ access, step, onOpen }: { access: Access; step: Step; onOpen?: () => void }) {
  const [open, setOpen] = useState(false);
  if (!hasJudgment(step)) return null;
  const { reason, before, after } = step.judgment;
  const label = 'AI 判定 · ' + verdicts[step.status];
  return (
    <>
      <button
        type="button"
        className="judgment"
        aria-haspopup="dialog"
        onClick={() => {
          onOpen?.();
          setOpen(true);
        }}
      >
        <span className="split">
          <strong className={step.status}>{label}</strong>
          <span>
            <Icon name="board" />
            操作前后对照
          </span>
        </span>
        <span>{reason}</span>
      </button>
      {open && (
        <Dialog label="操作前后对照" close={() => setOpen(false)}>
          <div className="visual-evidence judgment-evidence">
            <strong>{step.action}</strong>
            <div>
              <strong className={step.status}>{label}</strong>　{reason}
            </div>
            <div className="visual-pair">
              <EvidenceFrame access={access} digest={before} alt="操作前" />
              <EvidenceFrame access={access} digest={after} alt="操作后" />
            </div>
            <small>截图会遮盖部分表单内容。AI 同时参考了操作前后的页面状态。</small>
          </div>
        </Dialog>
      )}
    </>
  );
}

export function Checks({ checks, active }: { checks: Check[]; active: boolean }) {
  return (
    <details className="conditions" open={active}>
      <summary>
        <Icon name="receipt" />
        验收条件 · {checks.length} 项<Icon name="chevron" />
      </summary>
      <ol>
        {checks.map((c) => (
          <li key={c.id}>
            <span>{c.action}</span>
            <small>
              {c.target} · 预期 {expected(c, c.expected)}
            </small>
          </li>
        ))}
      </ol>
    </details>
  );
}

function ReviewButtons({ review, run, report }: { review?: ReviewControls; run: Job; report: Attempt }) {
  if (
    !review?.start ||
    review.run.id !== run.id ||
    review.report.buildId !== report.buildId ||
    review.report.digest !== report.digest
  )
    return null;
  const { start, disabled } = review;
  const canRepair = verdict(run, report) !== 'passed';
  return (
    <div className="review-actions">
      <div>
        <button type="button" disabled={disabled} onClick={() => start('recheck')}>
          <Icon name="refresh" />
          重新验收
        </button>
        {canRepair && (
          <button type="button" className="ink" disabled={disabled} onClick={() => start('repair')}>
            立即修复
          </button>
        )}
      </div>
      <small>
        重新验收沿用原条件，不改稿。
        {canRepair && '立即修复会先重试验收，确认应用有问题才改稿，最多修复并复验 2 轮，不生成新图。'}
        每次占 1 次任务，可能产生模型费用。
      </small>
    </div>
  );
}

export function Ticket({
  access,
  openArtwork,
  build,
  number,
  run,
  selected,
  select,
  watch,
  replay,
  sample,
  review,
}: {
  access: Access;
  openArtwork?: () => void;
  build?: Build;
  number: number;
  run: Job;
  selected: boolean;
  select: (build: Build) => void;
  watch: Watch;
  replay?: Replay;
  sample: boolean;
  review?: ReviewControls;
}) {
  const report = reportFor(run, build);
  const state = statusFor(run, build);
  const previous = report
    ? run.attempts[run.attempts.indexOf(report) - 1]
    : run.attempts.findLast((attempt) => attempt.buildId !== build?.id);
  const selectedReport =
    replay?.runId === run.id && replay.buildId === report?.buildId && replay.digest === report?.digest;
  const source =
    review?.build.id === build?.id && review?.base.version && review.base.id !== build?.id
      ? review.base
      : undefined;
  return (
    <>
      {build &&
        (report ? (
          <div
            title={'受测稿 ' + report.digest}
            className={
              'ticket review-ticket ' +
              (state === '已通过' ? 'approved' : state === '未通过' ? 'rejected' : 'incomplete')
            }
          >
            <div className="split">
              <div>
                <b>验收单</b>
                <small>
                  {sample ? '固定示例 · ' : ''}
                  {title(source ?? build, number)}
                  {source && ' 复查'} · {report.visual && '功能验收 '}
                  {resultCounts(run, report)}
                </small>
              </div>
              <span className="stamp">{state}</span>
            </div>
            <div className="results">
              {report.steps.map((s, i) => {
                const check = run.checks.find((c) => c.id === s.checkId);
                return (
                  <div key={s.checkId}>
                    <button
                      className="result-step"
                      onClick={() => watch(run, report, i)}
                      aria-pressed={selectedReport && replay?.step === i}
                    >
                      {mark(s.status)}
                      <span>
                        {s.action}
                        <StepReading check={check} step={s} previous={previous} />
                      </span>
                      <span className="at">{s.screenshot || report.video ? clock(s.atMs) : '详情'}</span>
                    </button>
                    <Judgment access={access} step={s} />
                  </div>
                );
              })}
              <SkippedChecks run={run} report={report} />
            </div>
            {report.visual && (
              <VisualSummary
                key={report.buildId}
                access={access}
                report={report.visual}
                previous={previous?.visual}
                openArtwork={selected ? openArtwork : undefined}
              />
            )}
            {report.note &&
              (!report.visual || report.status !== 'passed') &&
              report.note !== report.visual?.note && <p className="ticket-note">{report.note}</p>}
            <div className="split stub">
              {selected && !replay ? (
                <span className="barcode" role="img" aria-label="当前试用稿" />
              ) : (
                <button className="trial-link" onClick={() => select(source ?? build)}>
                  查看此稿
                </button>
              )}
              <button className="watch" onClick={() => watch(run, report)}>
                <Icon name={report.video ? 'play' : 'receipt'} />
                {report.video ? '回放验收' : '查看记录'}
              </button>
            </div>
            {selected && !sample && (!replay || selectedReport) && (
              <ReviewButtons review={review} run={run} report={report} />
            )}
          </div>
        ) : (
          <button className="ticket" onClick={() => select(build)} aria-pressed={selected && !replay}>
            <span className="split">
              <b>{title(build, number)}</b>
              <span className="stamp">{selected && !replay ? '查看中' : '打开'}</span>
            </span>
            <span className="split stub">
              <span className="barcode" />
              <small>
                {sample ? '固定示例 · ' : ''}
                {state}
              </small>
            </span>
          </button>
        ))}
      {previous && (
        <button
          className="before-fix"
          onClick={() =>
            watch(
              run,
              previous,
              Math.max(
                0,
                previous.steps.findIndex((s) => s.status === 'failed'),
              ),
            )
          }
        >
          <Icon name="camera" />
          {report ? '查看修复前的记录' : '查看上次验收记录'}
          <Icon name="arrow" />
        </button>
      )}
    </>
  );
}

function Still({ access, digest }: { access: Access; digest: string }) {
  const [invalid, setInvalid] = useState(false);
  const image = useMedia(access, digest, 'image/png');
  if (image.missing || invalid)
    return (
      <p role="alert">
        截图暂时不可用。
        <button
          className="text-action"
          onClick={() => {
            setInvalid(false);
            image.reload();
          }}
        >
          重试
        </button>
      </p>
    );
  if (!image.url) return <p role="status">正在读取截图…</p>;
  return <img src={image.url} alt="验收步骤实拍截图" onError={() => setInvalid(true)} />;
}

export function stepAt(steps: Step[], elapsedMs: number) {
  return Math.max(
    0,
    steps.findLastIndex((step) => step.atMs <= elapsedMs),
  );
}

function Player({
  access,
  run,
  report,
  replay,
  watch,
}: {
  access: Access;
  run: Job;
  report: Attempt;
  replay: Replay;
  watch: Watch;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const requestedMs = replay.step === null ? 0 : (report.steps[replay.step]?.atMs ?? 0);
  const [elapsed, setElapsed] = useState(requestedMs);
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const [still, setStill] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const movie = useMedia(access, report.video, 'video/webm');
  const position = stepAt(report.steps, elapsed);
  const current = report.steps[position];
  const noMovie = !report.video || movie.missing || invalid;
  const showStill = !!current?.screenshot && (still || noMovie);
  const end = report.durationMs;

  function seek(ms: number) {
    const el = video.current;
    if (el && el.readyState >= 1) el.currentTime = seekSeconds(ms, el.duration);
    setElapsed(ms);
  }
  function jump(el: HTMLVideoElement) {
    if (replay.step !== null) el.pause();
    seek(requestedMs);
    if (replay.step === null) void el.play().catch(() => {});
  }
  function togglePlay() {
    const el = video.current;
    if (!el) return;
    if (!el.paused) return el.pause();
    if (el.ended || elapsed >= end) seek(0);
    void el.play().catch(() => {});
  }
  useEffect(() => {
    setStill(false);
    const el = video.current;
    if (el && el.readyState >= 1) jump(el);
    else setElapsed(requestedMs);
  }, [replay]);

  return (
    <>
      <div className="media-stage">
        {movie.url && !noMovie && (
          <video
            src={movie.url}
            ref={video}
            preload="auto"
            playsInline
            muted
            hidden={showStill}
            aria-label="验收录像"
            onLoadedMetadata={(e) => {
              setReady(true);
              jump(e.currentTarget);
            }}
            onError={() => {
              setInvalid(true);
              setPlaying(false);
              setReady(false);
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => {
              setPlaying(false);
              setElapsed(end);
            }}
            onTimeUpdate={(e) => {
              // A paused seek already has the exact frozen timestamp. Updating it
              // from rounded video frames can highlight an adjacent step.
              if (!e.currentTarget.paused)
                setElapsed(Math.min(end, Math.round(e.currentTarget.currentTime * 1000)));
            }}
          />
        )}
        {showStill && current.screenshot ? (
          <Still key={current.screenshot} access={access} digest={current.screenshot} />
        ) : noMovie ? (
          <p>此步骤没有可用画面。</p>
        ) : !movie.url ? (
          <p role="status">正在读取录像…</p>
        ) : null}
      </div>
      <div className="media-foot split">
        {noMovie ? (
          <span role="status">
            {report.video ? '录像不可用' : '未留存可播放录像'}
            {showStill ? ' · 实拍截图 ' + clock(current.atMs) : '。'}
          </span>
        ) : showStill ? (
          <span>实拍截图 · {clock(current.atMs)}</span>
        ) : (
          <div className="transport" role="group" aria-label="录像控制">
            <button
              type="button"
              disabled={!ready}
              aria-label={playing ? '暂停验收录像' : elapsed >= end ? '重播验收录像' : '播放验收录像'}
              onClick={togglePlay}
            >
              <Icon name={playing ? 'pause' : elapsed >= end ? 'refresh' : 'play'} />
            </button>
            <input
              type="range"
              aria-label="验收录像进度"
              aria-valuetext={clock(elapsed) + ' / ' + clock(end)}
              disabled={!ready}
              min={0}
              max={end}
              step={1}
              value={elapsed}
              onChange={(e) => seek(e.currentTarget.valueAsNumber)}
              onKeyDown={(e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                seek(Math.max(0, Math.min(end, elapsed + (e.key === 'ArrowLeft' ? -500 : 500))));
              }}
            />
            <span className="timecode">
              {clock(elapsed)} / {clock(end)}
            </span>
          </div>
        )}
        {noMovie && report.video && (
          <button
            className="text-action"
            onClick={() => {
              setInvalid(false);
              movie.reload();
            }}
          >
            重试录像
          </button>
        )}
        {!noMovie && current?.screenshot && (
          <button
            className="text-action"
            disabled={!ready}
            onClick={() => {
              video.current?.pause();
              // A still is evidence for a specific step, not an arbitrary scrub
              // position. Return to that same marked frame in the recording.
              seek(current.atMs);
              setStill((v) => !v);
            }}
          >
            <Icon name={still ? 'play' : 'camera'} />
            {still ? '回到录像' : '查看截图'}
          </button>
        )}
      </div>
      <div className="replay-steps">
        {report.steps.map((step, i) => {
          const check = run.checks.find((c) => c.id === step.checkId);
          const previous = run.attempts[run.attempts.indexOf(report) - 1];
          return (
            <div key={step.checkId}>
              <button
                className="timeline-step"
                aria-pressed={position === i}
                onClick={() => watch(run, report, i)}
              >
                <span className="at">{clock(step.atMs)}</span>
                {mark(step.status)}
                <span>
                  {step.action}
                  <StepReading check={check} step={step} previous={previous} />
                </span>
                <span className={step.status}>{verdicts[step.status]}</span>
              </button>
              <Judgment access={access} step={step} onOpen={() => video.current?.pause()} />
            </div>
          );
        })}
        <SkippedChecks run={run} report={report} />
        {report.visual && (
          <VisualSummary
            access={access}
            report={report.visual}
            previous={run.attempts[run.attempts.indexOf(report) - 1]?.visual}
          />
        )}
        {report.note && report.note !== report.visual?.note && <p className="ticket-note">{report.note}</p>}
      </div>
    </>
  );
}

export function ReplayPanel({
  access,
  run,
  report,
  replay,
  watch,
  back,
  preview,
  version,
  review,
}: {
  access: Access;
  run: Job;
  report: Attempt;
  replay: Replay;
  watch: Watch;
  back: () => void;
  preview?: Build;
  version?: number | null;
  review?: ReviewControls;
}) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // A step can be selected while its video is scrolled out of view.
    if (body.current) body.current.scrollTop = 0;
  }, [replay]);
  const index = run.attempts.indexOf(report);
  const name = (n: number) => (n === 0 ? (run.action ? '重新验收' : '首次验收') : '第 ' + n + ' 次复验');
  return (
    <div className="replay-panel" aria-label="验收回放">
      <div className="bar split">
        <b>
          <Icon name="play" />
          验收回放
        </b>
        <button className="text-action" onClick={back}>
          <Icon name="back" />
          返回试用
        </button>
      </div>
      <div className="report-body" ref={body}>
        <div className="split round-header">
          {run.attempts.length > 1 ? (
            <div className="rounds">
              {run.attempts.map((a, n) => (
                <button key={a.buildId} aria-pressed={index === n} onClick={() => watch(run, a)}>
                  {name(n)} · {verdicts[verdict(run, a)]}
                </button>
              ))}
            </div>
          ) : (
            <b>
              {name(index)} · {verdicts[verdict(run, report)]}
            </b>
          )}
          <div className="tested-build">
            <small title={report.digest}>
              受测稿 {version ? 'V' + version + ' · ' : ''}
              {report.digest.slice(0, 8)}
            </small>
            {preview && preview.digest !== report.digest && (
              <small title={preview.digest}>当前试用 {preview.digest.slice(0, 8)}</small>
            )}
          </div>
        </div>
        <Player
          key={report.buildId}
          access={access}
          run={run}
          report={report}
          replay={replay}
          watch={watch}
        />
      </div>
      <ReviewButtons review={review} run={run} report={report} />
    </div>
  );
}
