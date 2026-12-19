import { useState } from 'react';
import type { VisualIssue, VisualReport, VisualView } from '../server/acceptance/types.js';
import type { Access } from './client.js';
import { Dialog, Icon, useMedia } from './ui.js';

const views = ['desktop', 'mobile', 'interaction'] as const;
const names = { desktop: '桌面', mobile: '手机', interaction: '操作后' };
const icons = { desktop: 'monitor', mobile: 'phone', interaction: 'pick' } as const;
const statuses = { passed: '已通过', failed: '未通过', warning: '有建议', unverified: '未验证' };

function frameFor(report: VisualReport | undefined, view: VisualView) {
  return report?.frames.find((f) => f.view === view && /^[a-f0-9]{64}$/.test(f.screenshot));
}

// Old attempts have no visual report. A new visual verdict always requires
// both initial viewports, even when no interaction screenshot was requested.
export function visualStatus(report: VisualReport): VisualReport['status'] {
  if (
    report.status === 'unverified' ||
    new Set(report.frames.map((f) => f.view)).size !== report.frames.length ||
    report.frames.some((frame) => !frameFor(report, frame.view)) ||
    !frameFor(report, 'desktop') ||
    !frameFor(report, 'mobile') ||
    report.issues.some((issue) => !frameFor(report, issue.view))
  )
    return 'unverified';
  const expected = report.issues.some((issue) => issue.severity === 'blocking')
    ? 'failed'
    : report.issues.length
      ? 'warning'
      : 'passed';
  return report.status === expected ? expected : 'unverified';
}

type Selection = { view: VisualView; compare?: boolean; focus?: number };

function VisualFrame({
  access,
  report,
  view,
  label,
  focus,
}: {
  access: Access;
  report: VisualReport;
  view: VisualView;
  label: string;
  focus?: number;
}) {
  const frame = frameFor(report, view);
  return (
    <EvidenceFrame
      access={access}
      digest={frame?.screenshot}
      alt={label + ' · ' + names[view] + (view === 'interaction' ? '截图' : '首屏')}
      view={view}
      issues={report.issues.filter((item) => item.view === view)}
      focus={focus}
    />
  );
}

export function EvidenceFrame({
  access,
  digest,
  alt,
  view = 'interaction',
  issues = [],
  focus,
}: {
  access: Access;
  digest?: string;
  alt: string;
  view?: VisualView;
  issues?: VisualIssue[];
  focus?: number;
}) {
  const image = useMedia(access, digest ?? null, 'image/png');
  const [invalid, setInvalid] = useState(false);
  const [original, setOriginal] = useState(false);
  const [selected, setSelected] = useState(focus);
  const marked = selected === undefined ? issues : issues.filter((_, i) => i === selected);
  return (
    <figure className={'visual-frame ' + view}>
      <figcaption className="split">
        <strong>{alt}</strong>
        {image.url && !invalid && (
          <button className="text-action" aria-pressed={original} onClick={() => setOriginal(!original)}>
            <Icon name="zoom" />
            {original ? '适应窗口' : '看原图'}
          </button>
        )}
      </figcaption>
      <div className={'visual-window' + (original ? ' original' : '')}>
        {!digest || image.missing || invalid ? (
          <p role="alert">
            截图暂时不可用。
            {digest && (
              <button
                className="text-action"
                onClick={() => {
                  setInvalid(false);
                  image.reload();
                }}
              >
                重试
              </button>
            )}
          </p>
        ) : image.url ? (
          <div className="visual-photo">
            <img src={image.url} alt={alt} onError={() => setInvalid(true)} />
            {!original && marked.some((i) => i.box) && (
              <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
                {marked.map(
                  ({ box, severity }, i) =>
                    box && (
                      <rect
                        key={i}
                        x={box.x}
                        y={box.y}
                        width={box.w}
                        height={box.h}
                        vectorEffect="non-scaling-stroke"
                        className={severity}
                      />
                    ),
                )}
              </svg>
            )}
          </div>
        ) : (
          <p role="status">正在读取截图…</p>
        )}
      </div>
      {issues.map((issue, i) =>
        issue.box ? (
          <button
            className="visual-finding"
            key={i}
            aria-pressed={!original && selected === i}
            onClick={() => {
              setSelected(!original && selected === i ? undefined : i);
              setOriginal(false);
            }}
          >
            <Finding issue={issue} />
          </button>
        ) : (
          <div className="visual-finding" key={i}>
            <Finding issue={issue} />
          </div>
        ),
      )}
    </figure>
  );
}

function Finding({ issue }: { issue: VisualIssue }) {
  return (
    <>
      <span className={issue.severity}>{issue.severity === 'blocking' ? '需修复' : '建议'}</span>
      <span>
        {names[issue.view]} · {issue.detail}
      </span>
    </>
  );
}

export function VisualSummary({
  access,
  report,
  previous,
  openArtwork,
}: {
  access: Access;
  report: VisualReport;
  previous?: VisualReport;
  openArtwork?: () => void;
}) {
  const [selection, setSelection] = useState<Selection>();
  const available = views.filter((view) => frameFor(report, view));
  const paired = available.filter((view) => frameFor(previous, view));
  const before = previous?.issues.find(
    (issue) => issue.severity === 'blocking' && paired.includes(issue.view),
  );
  const status = visualStatus(report);
  const comparing = selection?.compare && previous && paired.includes(selection.view);
  return (
    <section className="visual-summary" aria-label="视觉验收">
      <div className="visual-heading split">
        <strong>视觉验收 · {report.mode === 'full' ? 'AI 审查' : '基础检查'}</strong>
        <span className={status}>
          <Icon name={status === 'passed' ? 'check' : status === 'failed' ? 'close' : 'info'} />
          {statuses[status]}
        </span>
      </div>
      {report.note && <p className="ticket-note">{report.note}</p>}
      {report.issues.map((issue, i) =>
        frameFor(report, issue.view) ? (
          <button
            className="visual-finding"
            key={i}
            onClick={() =>
              setSelection({
                view: issue.view,
                focus: report.issues.slice(0, i).filter((item) => item.view === issue.view).length,
              })
            }
          >
            <Finding issue={issue} />
            <Icon name="zoom" />
          </button>
        ) : (
          <div className="visual-finding" key={i}>
            <Finding issue={issue} />
          </div>
        ),
      )}
      {report.needsArtwork && (
        <div className="artwork-request">
          本轮没有可用的重绘额度。要重绘，请在「配图」中勾选「按需生成配图」，再发送修改要求。
          {openArtwork && (
            <button className="text-action" onClick={openArtwork}>
              打开配图选项
            </button>
          )}
        </div>
      )}
      {available.length > 0 && (
        <div className="visual-links" role="group" aria-label="查看验收截图">
          {available.map((view) => (
            <button
              key={view}
              onClick={() => setSelection({ view })}
              aria-label={'查看' + names[view] + '截图'}
            >
              <Icon name={icons[view]} />
              {names[view]}
            </button>
          ))}
          {paired.length > 0 && (
            <button
              className="text-action"
              onClick={() => setSelection({ view: before?.view ?? paired[0], compare: true })}
            >
              修复前后对照
            </button>
          )}
        </div>
      )}
      {selection && (
        <Dialog label={comparing ? '修复前后对照' : '视觉验收截图'} close={() => setSelection(undefined)}>
          <div className="visual-evidence">
            <div className="rounds" role="group" aria-label="截图视角">
              {available.map((view) => (
                <button
                  key={view}
                  aria-pressed={selection.view === view}
                  onClick={() => setSelection({ view, compare: selection.compare && paired.includes(view) })}
                >
                  <Icon name={icons[view]} />
                  {names[view]}
                </button>
              ))}
              {paired.includes(selection.view) && (
                <button
                  aria-pressed={!!comparing}
                  onClick={() => setSelection({ ...selection, compare: !comparing })}
                >
                  <Icon name="board" />
                  修复前后对照
                </button>
              )}
            </div>
            <div className={comparing ? 'visual-pair' : undefined}>
              {comparing && previous && (
                <VisualFrame
                  key={'before-' + selection.view}
                  access={access}
                  report={previous}
                  view={selection.view}
                  label="修复前"
                />
              )}
              <VisualFrame
                key={'after-' + selection.view}
                access={access}
                report={report}
                view={selection.view}
                label={comparing ? '本次复验' : '本次验收'}
                focus={selection.focus}
              />
            </div>
          </div>
        </Dialog>
      )}
    </section>
  );
}
