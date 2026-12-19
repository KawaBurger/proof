import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { evidence, type Access } from './client.js';

const paths = {
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 10h18',
  arrow: 'M5 19 19 5M6 5h13v13',
  refresh: 'M20 9a8 8 0 1 0-.5 7M20 3v6h-6',
  back: 'M20 12H4m7-7-7 7 7 7',
  stop: 'M5 5h14v14H5Z',
  cup: 'M3 8h14v6a6 6 0 0 1-6 6H9a6 6 0 0 1-6-6zM17 8h2a3 3 0 0 1 0 6h-2M2 22h17M7 2v2m5-2v2',
  plus: 'M12 4v16M4 12h16',
  send: 'M12 20V4M5 11l7-7 7 7',
  phone: 'M7 2h10a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1ZM11 18h2',
  monitor: 'M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM12 17v4m-4 0h8',
  chevron: 'm6 9 6 6 6-6',
  board: 'M4 4h16v16H4zM9 4v16M14.5 4v16',
  bill: 'M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21zM9 8h6M9 12h4',
  clock: 'M3 6v5h5M3 11a9 9 0 1 1 3 8M12 7v5l3 2',
  close: 'M5 5l14 14M5 19 19 5',
  check: 'm4 12 5 5L20 6',
  play: 'M8 5v14l11-7z',
  pause: 'M6 5h3v14H6zM15 5h3v14h-3z',
  camera: 'M3 5h18v14H3z M3 16l6-6 7 9 M13 15l3-3 5 5M15 9h.1',
  info: 'M12 8h.01M12 12v4m9-4a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
  receipt: 'M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21zM8.5 8h7m-7 4h5',
  pick: 'M3 3l6 17 3-7 7-3L3 3zm10 10 7 7',
  zoom: 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0zm-2 6 6 6M6 10h8m-4-4v8',
  publish: 'M12 16V3m-5 5 5-5 5 5M4 14v7h16v-7',
  copy: 'M8 8h12v13H8zM4 16H3V3h12v1',
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
export function Dialog({
  label,
  close,
  children,
}: {
  label: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="paper-dialog"
      aria-label={label}
      onCancel={close}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div>
        <div className="split dialog-title">
          <h2>{label}</h2>
          <button type="button" aria-label="关闭" onClick={close}>
            <Icon name="close" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
export function Star() {
  return (
    <svg viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <path
        d="M16 0v32M0 16h32M4.7 4.7l22.6 22.6m0-22.6L4.7 27.3M9.9 1.2 22.1 30.8M1.2 22.1 30.8 9.9M1.2 9.9l29.6 12.2M22.1 1.2 9.9 30.8"
        stroke="currentColor"
        strokeWidth="3.4"
      />
    </svg>
  );
}
export const message = (e: unknown) => (e instanceof Error ? e.message : '请稍后再试。');
export const draftKey = (id: string) => 'proof:draft:' + id;
export const noticeKey = (id: string) => 'proof:notice:' + id;
export function submitWithEnter(e: KeyboardEvent<HTMLTextAreaElement>) {
  if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
  if (!e.metaKey && !e.ctrlKey && window.matchMedia('(pointer: coarse)').matches) return;
  e.preventDefault();
  if (!e.repeat) e.currentTarget.form?.requestSubmit();
}
export function formatDate(value: string) {
  return new Date(value).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

type MediaType = Parameters<typeof evidence>[2];
type Download = { controller: AbortController; result: Promise<Blob>; readers: number };
const downloads = new Map<string, Download>();
const artwork = new Map<string, { blob: Blob; expiry: ReturnType<typeof setTimeout> }>();

// Project records are re-created on health refresh. Scope the in-memory key to
// the actual capability, and never put it in a URL, browser storage or a log.
const artworkKey = (a: Access, digest: string) => JSON.stringify([a.projectId, a.token, digest]);

function forget(key: string) {
  clearTimeout(artwork.get(key)?.expiry);
  artwork.delete(key);
}

function remember(key: string, blob: Blob) {
  if (artwork.size >= 12) forget(artwork.keys().next().value!);
  const expiry = setTimeout(() => artwork.delete(key), 60_000);
  expiry.unref?.();
  artwork.set(key, { blob, expiry });
}

export async function readMedia(
  access: Access,
  digest: string,
  type: MediaType,
  signal: AbortSignal,
  refresh = false,
) {
  if (type !== 'project-image') return evidence(access, digest, type, signal);
  signal.throwIfAborted();
  const key = artworkKey(access, digest);
  if (refresh) forget(key);
  const cached = artwork.get(key);
  if (cached) return cached.blob;

  let active = downloads.get(key);
  if (!active) {
    const controller = new AbortController();
    const result = evidence(access, digest, type, controller.signal)
      .then((blob) => {
        controller.signal.throwIfAborted();
        remember(key, blob);
        return blob;
      })
      .finally(() => {
        if (downloads.get(key)?.controller === controller) downloads.delete(key);
      });
    active = { controller, result, readers: 0 };
    downloads.set(key, active);
  }
  const shared = active;
  shared.readers++;
  return new Promise<Blob>((resolve, reject) => {
    const leave = () => {
      if (--shared.readers === 0 && downloads.get(key) === shared) {
        downloads.delete(key);
        shared.controller.abort();
      }
      reject(signal.reason);
    };
    signal.addEventListener('abort', leave, { once: true });
    shared.result.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
  });
}

// Only authenticated bytes can be shared. Every component owns its own URL.
export function useMedia(
  access: Access,
  digest: string | null,
  type: MediaType,
) {
  const [asset, setAsset] = useState<{
    projectId: string; token: string; type: MediaType; digest: string; url?: string; missing?: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  const reload = useRef(false);
  useEffect(() => {
    const refresh = reload.current;
    reload.current = false;
    setAsset(undefined);
    if (!digest) return;
    const source = { projectId: access.projectId, token: access.token, digest, type };
    const request = new AbortController();
    let handle: string | undefined;
    readMedia(access, digest, type, request.signal, refresh)
      .then((blob) => {
        if (request.signal.aborted) return;
        handle = URL.createObjectURL(blob);
        setAsset({ ...source, url: handle });
      })
      .catch(() => {
        if (!request.signal.aborted) setAsset({ ...source, missing: true });
      });
    return () => {
      request.abort();
      if (handle) URL.revokeObjectURL(handle);
    };
  }, [access.projectId, access.token, digest, type, retry]);
  const current = asset?.digest === digest && asset.type === type &&
    asset.projectId === access.projectId && asset.token === access.token;
  return {
    url: current ? asset.url : undefined,
    missing: current && !!asset.missing,
    reload: () => {
      reload.current = true;
      setRetry((v) => v + 1);
    },
  };
}
