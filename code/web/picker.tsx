import { imageEstimate, type Frame, type GenerateOptions } from './client.js';
import { Icon } from './ui.js';

export type Picked = {
  ticket: string;
  token: string;
  label: string;
  image: boolean;
  replaceable: boolean;
  scope: 'one' | 'all';
  replaceImage: boolean;
};

// The sandbox has an opaque origin. Bind its short-lived token to the exact
// WindowProxy and preview channel. Display text is never submitted as authority.
export function readPick(event: MessageEvent, source: Window | null, frame: Frame): Picked | undefined {
  if (!source || event.source !== source || event.origin !== 'null') return;
  const data = event.data;
  if (
    !data ||
    typeof data !== 'object' ||
    data.type !== 'proof:picked' ||
    !frame.channel ||
    !frame.ticket ||
    data.channel !== frame.channel ||
    typeof data.token !== 'string' ||
    !/^[a-zA-Z0-9_-]{32}$/.test(data.token) ||
    typeof data.label !== 'string' ||
    !data.label.trim() ||
    data.label.length > 200 ||
    typeof data.image !== 'boolean' ||
    typeof data.replaceable !== 'boolean'
  )
    return;
  return {
    ticket: frame.ticket,
    token: data.token,
    label: data.label.trim(),
    image: data.image,
    replaceable: data.replaceable,
    scope: 'one',
    replaceImage: false,
  };
}

export function submission(item: Picked): NonNullable<GenerateOptions['selection']> {
  return {
    ticket: item.ticket,
    token: item.token,
    scope: item.scope,
    ...(item.image && item.scope === 'one' && item.replaceImage && { replaceImage: true }),
  };
}

export function Reference({
  item,
  active,
  images,
  qwenImageMicro,
  change,
}: {
  item: Picked;
  active: boolean;
  images: boolean;
  qwenImageMicro?: number;
  change: (item?: Picked) => void;
}) {
  return (
    <div className="reference">
      <div className="split">
        <strong>
          <Icon name={item.image ? 'camera' : 'pick'} />
          <bdi>{item.label}</bdi>
        </strong>
        <button type="button" aria-label="移除引用" disabled={!active} onClick={() => change()}>
          <Icon name="close" />
        </button>
      </div>
      <div className="scope" role="group" aria-label="修改范围">
        <button
          type="button"
          disabled={!active}
          aria-pressed={item.scope === 'one'}
          onClick={() => change({ ...item, scope: 'one' })}
        >
          只改这一项
        </button>
        <button
          type="button"
          disabled={!active}
          aria-pressed={item.scope === 'all'}
          onClick={() => change({ ...item, scope: 'all', replaceImage: false })}
        >
          改全部同类
        </button>
      </div>
      {item.image &&
        item.scope === 'one' &&
        (images ? (
          <label>
            <input
              type="checkbox"
              disabled={!active}
              checked={item.replaceImage}
              onChange={(event) => change({ ...item, replaceImage: event.target.checked })}
            />
            <span>
              {item.replaceable ? '参照原图重绘' : '按描述生成新图'} · {imageEstimate(qwenImageMicro)} / 张
            </span>
          </label>
        ) : (
          <small>生图未启用，仍可修改图片样式。</small>
        ))}
    </div>
  );
}
