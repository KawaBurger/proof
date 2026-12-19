import { useLayoutEffect, useRef, useState } from 'react';
import type { Health } from './client.js';
import { Icon } from './ui.js';

function accessMessage(health: Health) {
  if (health.access === 'paused') return '新任务暂时关闭，已有项目仍可查看。';
  if (health.mode === 'fixture') {
    return health.demoUrl
      ? 'AI 制作暂未开放。你可以试用咖啡点单页，观看验收录像。'
      : 'AI 制作暂未开放，示例准备中。';
  }
  return '用专属邀请链接打开，即可自由创作、体验自动修复，无需注册。';
}

const presentations = {
  tour: {
    title: 'Proof · 完整演示',
    description: '从提出需求、生成网页，到修改和验收。',
    url: '/demo/proof-tour.mp4',
  },
  sample: {
    title: '周末咖啡摊',
    description: '试试先加一杯燕麦拿铁，再加一杯冰美式。示例不会提交或保存订单。',
  },
  video: {
    title: '周末咖啡摊 · 验收录像',
    description: '真实浏览器录屏，按固定步骤检查加购和满减。',
    url: '/api/demo/video',
  },
};
type Presentation = keyof typeof presentations;

function Movie({ mode }: { mode: 'tour' | 'video' }) {
  const [failed, setFailed] = useState(false);
  if (failed)
    return (
      <div className="movie-error" role="alert">
        暂时无法播放，请检查网络后重试。
        <button className="text-action" onClick={() => setFailed(false)}>重新加载</button>
      </div>
    );
  return (
    <video
      controls
      autoPlay
      playsInline
      muted
      src={presentations[mode].url}
      aria-label={presentations[mode].title}
      onError={() => setFailed(true)}
    />
  );
}

// Only mount the selected recording after a click. Closing releases both media and the sample frame.
export function ShowcasePlayer({
  initial,
  demoUrl,
  close,
}: {
  initial: Presentation;
  demoUrl?: string | null;
  close: () => void;
}) {
  const [mode, select] = useState<Presentation>(initial);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  const { title, description } = presentations[mode];
  return (
    <dialog
      ref={dialog}
      aria-label={title}
      className={'showcase-player play-' + mode}
      onCancel={close}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div>
        <div className="split dialog-title">
          <h2>{title}</h2>
          <button type="button" aria-label="关闭" onClick={close}><Icon name="close" /></button>
        </div>
        {mode === 'sample' ? (
          <iframe
            sandbox="allow-scripts"
            title="周末咖啡摊示例"
            referrerPolicy="no-referrer"
            src={demoUrl ?? undefined}
          />
        ) : (
          <Movie key={mode} mode={mode} />
        )}
        <div className="split show-notes">
          <small>{description}</small>
          {demoUrl && (
            <button
              className="text-action"
              onClick={() => select(mode === 'sample' ? 'video' : 'sample')}
            >
              {mode === 'sample' ? '观看验收录像' : '试用咖啡点单页'} <Icon name="arrow" />
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function Showcase({ health }: { health: Health }) {
  const [mode, open] = useState<Presentation>();
  return (
    <section className="showcase" aria-label="公开体验">
      <div className="demo-links">
        <button className="ink" aria-haspopup="dialog" onClick={() => open('tour')}>
          <Icon name="play" /> 观看完整演示
        </button>
        {health.demoUrl && (
          <>
            <button className="coffee-preview" aria-haspopup="dialog" onClick={() => open('sample')}>
              <Icon name="cup" /> 试用咖啡点单页
            </button>
            <button className="text-action" aria-haspopup="dialog" onClick={() => open('video')}>
              观看验收录像 <Icon name="arrow" />
            </button>
          </>
        )}
      </div>
      <p><Icon name="info" />{accessMessage(health)}</p>
      {mode && <ShowcasePlayer initial={mode} demoUrl={health.demoUrl} close={() => open(undefined)} />}
    </section>
  );
}

export function WorkshopDemos({
  health,
  creating,
  repair,
}: {
  health: Health;
  creating?: 'sample' | 'repair' | 'project';
  repair: () => void;
}) {
  const [show, setShow] = useState(false);
  const enabled = health.ready && health.mode === 'agent' && health.verifier &&
    health.access !== 'paused' && health.access !== 'guest';
  return (
    <section className="workshop-demos" aria-label="体验 Proof">
      {enabled && (
        <button className="repair-demo" disabled={!!creating} onClick={repair}>
          <span className="demo-icon"><Icon name="refresh" /></span>
          <span>
            <strong>{creating === 'repair' ? '正在打开…' : '体验自动修复'}</strong>
            <small>修复咖啡摊满减错误 · 调用 AI</small>
          </span>
        </button>
      )}
      <button aria-haspopup="dialog" onClick={() => setShow(true)} disabled={!!creating}>
        <span className="demo-icon"><Icon name="play" /></span>
        <span>
          <strong>观看完整演示</strong>
          <small>从一句话到验收回放</small>
        </span>
      </button>
      {show && <ShowcasePlayer initial="tour" demoUrl={health.demoUrl} close={() => setShow(false)} />}
    </section>
  );
}
