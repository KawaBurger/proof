import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  containsCredential,
  imageEstimate,
  type Access,
  type Design,
  type DesignChoice,
  type Health,
  type Project,
} from './client.js';
import { reportFor, sheet, type Build, type Job } from './review.js';
import { Dialog, draftKey, Icon, useMedia } from './ui.js';

export type Preferences = { design: boolean; assets: boolean; search: boolean };
export function imagePreferences(health: Health | undefined, value: Preferences) {
  return {
    design: !!health?.images && value.design,
    assets: !!health?.images && value.assets,
    search: !!health?.pixabay && value.search,
  };
}
export function editImages(health: Health | undefined, value: Preferences, replaceImage = false) {
  if (replaceImage) return {};
  const { assets, search } = imagePreferences(health, value);
  return { ...(assets && { assets }), ...(search && { search }) };
}
export function ImageOptions({
  health,
  value,
  update,
  disabled,
  editing = false,
}: {
  health: Health;
  value: Preferences;
  update: (preferences: Preferences) => void;
  disabled: boolean;
  editing?: boolean;
}) {
  if (health.mode !== 'agent' || (!health.images && !health.pixabay)) return null;
  const batch = '3 张' + imageEstimate(health.qwenImageMicro, 3);
  function option(key: keyof Preferences, name: string, purpose: string, price: string) {
    return (
      <label>
        <input
          type="checkbox"
          checked={value[key]}
          disabled={disabled}
          onChange={(event) => update({ ...value, [key]: event.target.checked })}
        />
        <span>
          {name}
          {!editing && <small>{purpose}</small>}
          <small>{price}</small>
        </span>
      </label>
    );
  }
  return (
    <div className="image-options" role="group" aria-label={editing ? '本次配图' : '设计与素材'}>
      {!editing && health.images && option('design', '先选设计稿', '先看整页效果，再选版式', batch)}
      {health.images && option('assets', '按需生成配图', '为网页绘制插画或商品图', '最多 ' + batch)}
      {health.pixabay && option('search', '从 Pixabay 配图', '为网页查找现成图片', '免生图费')}
      {health.images && value.assets && (
        <small className="redraw-consent">验收发现配图有误时可自动重绘，计入本轮 3 张配图额度。</small>
      )}
    </div>
  );
}

export type Picture = { digest: string; label: string; screenshot?: boolean };
export function ProofImage({
  access,
  picture,
  thumbnail = false,
  children,
}: {
  access: Access;
  picture: Picture;
  thumbnail?: boolean;
  children?: (url: string, invalid: () => void) => ReactNode;
}) {
  const media = useMedia(access, picture.digest, picture.screenshot ? 'image/png' : 'project-image');
  const [invalid, setInvalid] = useState<string>();
  const failed = media.missing || (!!invalid && invalid === media.url);
  if (thumbnail && (failed || !media.url))
    return <span className="thumbnail-status">{failed ? '缩略图暂不可用' : '读取缩略图…'}</span>;
  if (failed)
    return (
      <span role="alert">
        图片暂不可用。
        <button className="text-action" onClick={media.reload}>
          重新读取
        </button>
      </span>
    );
  if (!media.url) return <span role="status">正在读取图片…</span>;
  const markInvalid = () => setInvalid(media.url);
  if (children) return children(media.url, markInvalid);
  return <img src={media.url} alt={picture.label} onError={markInvalid} />;
}

export function ZoomImage({ access, picture }: { access: Access; picture: Picture }) {
  const [zoom, setZoom] = useState(false);
  const [original, setOriginal] = useState(false);
  return (
    <ProofImage access={access} picture={picture}>
      {(url, invalid) => (
        <>
          <button
            className="zoom-image"
            aria-label={'放大查看' + picture.label}
            onClick={() => {
              setOriginal(window.matchMedia('(max-width: 570px)').matches);
              setZoom(true);
            }}
          >
            <img src={url} alt={picture.label} onError={invalid} />
            <span>
              <Icon name="zoom" />
            </span>
          </button>
          {zoom && (
            <Dialog label={picture.label} close={() => setZoom(false)}>
              <div
                className={original ? 'large-image natural' : 'large-image'}
                tabIndex={original ? 0 : undefined}
              >
                <img src={url} alt={picture.label} />
              </div>
              <button className="text-action image-size" onClick={() => setOriginal(!original)}>
                <Icon name="zoom" />
                {original ? '适应窗口' : '查看原始大小'}
              </button>
            </Dialog>
          )}
        </>
      )}
    </ProofImage>
  );
}

export function chosenPicture(design?: Design | null): Picture | undefined {
  if (!design || design.status !== 'selected') return;
  const option = design.options.find((item) => item.id === design.chosen && item.status === 'ready');
  if (option?.digest) return { digest: option.digest, label: '选定稿 · ' + option.title };
}

// Edits may inherit an earlier design. Follow only this build's ancestry, never
// a more recent run from a different branch of the project.
export function designFor(data: Project, build: Build) {
  const visited = new Set<string>();
  let source: Build | undefined = build;
  while (source && !visited.has(source.id)) {
    visited.add(source.id);
    const runId: string = source.runId;
    const run = data.runs.find((job) => job.id === runId);
    const picture = chosenPicture(run?.design);
    if (picture) return picture;
    source = run?.baseBuildId ? data.builds.find((item) => item.id === run.baseBuildId) : undefined;
  }
}

export function screenshotFor(run: Job | undefined, build?: Build): Picture | undefined {
  const report = reportFor(run, build);
  const desktop = report?.visual?.frames.find((f) => f.view === 'desktop');
  if (desktop) return { digest: desktop.screenshot, label: '验收实拍 · 桌面首屏', screenshot: true };
  const step = report?.steps.find((step) => step.screenshot);
  if (step?.screenshot)
    return { digest: step.screenshot, label: '验收实拍 · ' + step.action, screenshot: true };
}

export function DesignCompare({
  access,
  picture,
  screenshot,
  close,
}: {
  access: Access;
  picture: Picture;
  screenshot?: Picture;
  close: () => void;
}) {
  return (
    <Dialog label="设计稿与验收实拍" close={close}>
      <div className="compare">
        {[picture, screenshot].map((item, index) => (
          <div key={index}>
            <strong>{item?.label ?? '验收实拍'}</strong>
            <div className="artwork">
              {item ? <ZoomImage access={access} picture={item} /> : <span>这份试用稿还没有验收截图。</span>}
            </div>
          </div>
        ))}
      </div>
      <p className="caption">
        静态稿用于对照风格和布局。优先展示本次验收的桌面首屏，旧稿可能包含操作后的状态。
      </p>
    </Dialog>
  );
}

export function DesignBoard({
  access,
  design,
  qwenImageMicro,
  disabled,
  choose,
  error,
}: {
  access: Access;
  design: Design;
  qwenImageMicro?: number;
  disabled: boolean;
  choose: (choice: DesignChoice) => void;
  error?: string;
}) {
  const key = draftKey('design:' + design.batch);
  const [notes, setNotes] = useState(() =>
    typeof sessionStorage === 'undefined' ? '' : (sessionStorage.getItem(key) ?? ''),
  );
  const sensitive = containsCredential(notes);
  const drawing = design.status === 'drawing';
  const locked = disabled || design.status !== 'waiting' || sensitive;
  const ready = design.options.filter((item) => item.status === 'ready' && item.digest).length;
  const failed = design.options.filter((item) => item.status === 'failed' && item.retryable).length;
  const total = design.options.length;
  useEffect(() => {
    if (window.matchMedia('(max-width: 760px)').matches)
      document.getElementById('preview')?.scrollIntoView({ block: 'start' });
  }, [design.batch]);
  function send(action: DesignChoice['action'], optionId?: string) {
    if (locked) return;
    const feedback = notes.trim();
    choose({ batch: design.batch, action, ...(optionId && { optionId }), ...(feedback && { feedback }) });
  }
  return (
    <section id="preview" className="design-board" aria-label="静态设计稿">
      <div className="bar split">
        <b>静态设计稿 · 第 {design.round} 组</b>
        <button
          className="text-action design-jump"
          onClick={() => document.getElementById('design-actions')?.scrollIntoView({ block: 'center' })}
        >
          选稿操作
        </button>
        <span className="edition" role="status">
          {drawing ? '正在出稿' : '已出稿'} · {ready} / {total}
        </span>
      </div>
      <div className="design-paper">
        <div className="design-heading">
          <span className="cap">DESIGN PROOFS</span>
          <h2>{drawing ? '正在准备设计稿' : ready ? '挑一张，开始制作。' : '这组稿件暂未出图'}</h2>
          <p>点击图片可放大。只制作选定的一版，文字、价格和功能以你的需求为准。</p>
          <button
            className="text-action notes-link"
            onClick={() => document.getElementById('design-notes')?.focus()}
          >
            先补充意见
          </button>
        </div>
        <div className={'proofs' + (total === 2 ? ' two' : '')}>
          {design.options.map((item, index) => (
            <section className="proof-card" key={item.id}>
              <div className="split">
                <span className="proof-no">NO. {sheet(index)}</span>
                <span className="barcode" />
              </div>
              <div className="artwork">
                {item.status === 'ready' && item.digest ? (
                  <ZoomImage access={access} picture={{ digest: item.digest, label: item.title }} />
                ) : item.status === 'failed' ? (
                  <span role="alert">{item.error || '这张稿件未能生成。'}</span>
                ) : (
                  <span className="queued">
                    <img src="/press.svg" alt="" className={item.status === 'drawing' ? 'printing' : ''} />
                    {item.status === 'drawing' ? '正在绘制…' : '等待出稿'}
                  </span>
                )}
              </div>
              <h3>{item.title}</h3>
              <p>{item.description}</p>
              <button
                className="ink"
                disabled={locked || item.status !== 'ready' || !item.digest}
                aria-label={'用这版 · ' + item.title}
                onClick={() => send('select', item.id)}
              >
                用这版 <Icon name="arrow" />
              </button>
            </section>
          ))}
        </div>
        <div className="proof-actions" id="design-actions">
          <label htmlFor="design-notes">
            补充意见 <small>选填，随本次选择一起提交</small>
          </label>
          <textarea
            id="design-notes"
            maxLength={1000}
            rows={2}
            disabled={disabled}
            value={notes}
            placeholder="比如，保留第一张的插画，用第二张的紧凑排版。"
            onChange={(event) => {
              const text = event.target.value;
              setNotes(text);
              if (text && !containsCredential(text)) sessionStorage.setItem(key, text);
              else sessionStorage.removeItem(key);
            }}
          />
          {sensitive && <p role="alert">补充意见里可能包含密钥，请先移除。</p>}
          {error && <p role="alert">{error}</p>}
          <button
            className="text-action design-jump"
            onClick={() => document.getElementById('preview')?.scrollIntoView()}
          >
            回到稿件
          </button>
          {drawing ? (
            <small>本组完成后即可选择。刷新页面仍可查看进度。</small>
          ) : (
            <div className="choices">
              {ready > 0 && (
                <button disabled={locked} onClick={() => send('auto')}>
                  帮我选
                </button>
              )}
              {failed > 0 && (
                <button disabled={locked} onClick={() => send('retry')}>
                  只重试失败稿 · 每张{imageEstimate(qwenImageMicro)}
                </button>
              )}
              {design.round < 2 && (
                <button disabled={locked} onClick={() => send('regenerate')}>
                  <Icon name="refresh" />
                  换一组 · {imageEstimate(qwenImageMicro, total)}
                </button>
              )}
              <button disabled={locked} onClick={() => send('skip')}>
                跳过选稿，直接制作
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

// Project images require an authenticated fetch. Defer it until the reader
// approaches this part of the conversation, reserving space while it loads.
function GalleryPicture({
  access,
  picture,
  selected,
  children,
}: {
  access: Access;
  picture: Picture;
  selected?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: '240px' },
    );
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);
  return (
    <figure ref={ref} className={selected ? 'chosen' : undefined}>
      <div className="artwork">{visible && <ZoomImage access={access} picture={picture} />}</div>
      <figcaption>
        {selected && (
          <b>
            <Icon name="check" />
            已选
          </b>
        )}
        {children}
      </figcaption>
    </figure>
  );
}

export function RunImages({ access, run }: { access: Access; run: Job }) {
  const previous = run.previousDesigns ?? [];
  const groups = run.design ? [...previous, run.design] : previous;
  const images = run.images ?? [];
  return (
    <>
      {groups.map((group) => {
        const ready = group.options.filter((item) => item.status === 'ready' && item.digest);
        if (!ready.length) return null;
        const replaced = group.batch !== run.design?.batch;
        return (
          <section className="run-gallery" key={group.batch} aria-label={'第 ' + group.round + ' 组设计稿'}>
            <div className="split">
              <strong>设计稿 · 第 {group.round} 组</strong>
              <small>{replaced ? '已换组' : group.status === 'skipped' ? '已跳过' : '点击放大'}</small>
            </div>
            <div className="gallery-grid">
              {ready.map((item) => {
                const selected = !replaced && group.status === 'selected' && group.chosen === item.id;
                return (
                  <GalleryPicture
                    key={item.id}
                    access={access}
                    picture={{ digest: item.digest!, label: (selected ? '选定稿 · ' : '') + item.title }}
                    selected={selected}
                  >
                    {item.title}
                  </GalleryPicture>
                );
              })}
            </div>
          </section>
        );
      })}
      {images.length > 0 && (
        <section className="run-gallery" aria-label="本轮配图">
          <div className="split">
            <strong>本轮配图 · {images.length} 张</strong>
            <small>点击放大</small>
          </div>
          <div className="gallery-grid">
            {images.map((item) => (
              <GalleryPicture
                key={item.digest}
                access={access}
                picture={{ digest: item.digest, label: item.title }}
              >
                {item.title}
                <small>
                  {item.source === 'qwen' ? '千问生成' : 'Pixabay ' + (item.author ?? '')}
                  {item.source === 'pixabay' &&
                    item.url &&
                    /^https:\/\/(?:www\.)?pixabay\.com\//.test(item.url) && (
                      <>
                        {' '}
                        <a className="text-action" target="_blank" rel="noopener noreferrer" href={item.url}>
                          来源
                        </a>
                      </>
                    )}
                </small>
              </GalleryPicture>
            ))}
          </div>
        </section>
      )}
    </>
  );
}
