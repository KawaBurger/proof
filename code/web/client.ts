import type { readProject, Run, RunEvent } from '../server/db/index.js';
import type { Choice, Design } from '../server/images/store.js';

export type Project = Awaited<ReturnType<typeof readProject>> & {
  publicationUrl: string | null;
};
export type Version = Project['versions'][number];
export type { Design, Choice as DesignChoice };
export type GenerateOptions = {
  design?: boolean;
  assets?: boolean;
  search?: boolean;
  fromVersionId?: string;
  selection?: { ticket: string; token: string; scope: 'one' | 'all'; replaceImage?: boolean };
};
export type Access = {
  projectId: string;
  token: string;
  name: string;
  createdAt?: string;
  fixture?: boolean;
  repair?: boolean;
};
export type Health = {
  access?: 'guest' | 'invited' | 'paused';
  demoUrl?: string | null;
  online?: boolean;
  ready: boolean;
  database: boolean;
  builder: boolean;
  verifier?: boolean;
  images?: boolean;
  qwenImageMicro?: number;
  pixabay?: boolean;
  modelConfigured: boolean;
  mode: 'agent' | 'fixture';
};
// Older servers only offered Beijing pricing. Round once for the entire batch.
export function imageEstimate(unitMicro = 100_000, count = 1) {
  const fen = Math.round((unitMicro * count) / 10_000);
  return '约 ¥' + (fen / 100).toFixed(2);
}

const prefix = 'proof:access:';
export const containsCredential = (value: string) =>
  /#invite\/[\w-]{43}|(?<!\w)sk-[A-Za-z0-9_.-]{12,}/i.test(value);

export function savedProjects(): Access[] {
  const projects: Access[] = [];
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue;
    try {
      const record = JSON.parse(localStorage.getItem(key)!);
      if (
        typeof record?.name === 'string' &&
        typeof record.token === 'string' &&
        record.projectId === key.slice(prefix.length)
      )
        projects.push(record);
    } catch {
      /* A corrupt entry must not hide the other projects. */
    }
  }
  return projects.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
}

const projectPath = (access: Access) => '/api/projects/' + encodeURIComponent(access.projectId);
const auth = (access: Access) => ({ Authorization: 'Bearer ' + access.token });

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, access?: Access, body?: object, signal?: AbortSignal): Promise<T> {
  const url = (access ? projectPath(access) : '/api') + path;
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(access && auth(access)),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
    signal,
  }).catch(() => {
    throw new TypeError('无法连接工作台，请检查网络或服务状态。');
  });
  const value = await res.json();
  if (!res.ok) throw new RequestError(res.status, value.error || '服务暂时不可用。');
  return value;
}

export async function create(name: string, fixture: boolean, repair = false) {
  const access = {
    ...(await request<Pick<Access, 'projectId' | 'token'>>('/projects', undefined, { name })),
    name,
    fixture,
    repair,
    createdAt: new Date().toISOString(),
  };
  localStorage.setItem(prefix + access.projectId, JSON.stringify(access));
  return access;
}

export const load = (a: Access, signal?: AbortSignal) => request<Project>('', a, undefined, signal);
export const buildSample = (a: Access, repair = false) =>
  request<Run>('/runs', a, { template: repair ? 'coffee-repair' : 'coffee' });
export const answer = (a: Access, id: string, answer: string) =>
  request<Run>('/runs/' + encodeURIComponent(id) + '/answer', a, { answer });
export async function evidence(
  a: Access,
  digest: string,
  type: 'video/webm' | 'image/png' | 'project-image',
  signal: AbortSignal,
) {
  const image = type === 'project-image';
  const name = image ? '项目图片' : '验收证据';
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error(name + '编号无效。');
  const allowed = image ? ['image/jpeg', 'image/png', 'image/webp'] : [type];
  const response = await fetch(projectPath(a) + (image ? '/images/' : '/evidence/') + digest, {
    headers: { ...auth(a), Accept: allowed.join(', ') },
    signal,
    redirect: 'error',
    cache: 'no-store',
  });
  const mime = response.headers.get('content-type')?.split(';')[0] ?? '';
  if (!response.ok || !allowed.includes(mime)) throw new Error('没有找到这份' + name + '。');
  const bytes = await response.arrayBuffer();
  const computed = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (!bytes.byteLength || Array.from(computed, (n) => n.toString(16).padStart(2, '0')).join('') !== digest)
    throw new Error(name + '与记录不符。');
  signal.throwIfAborted();
  return new Blob([bytes], { type: mime });
}
export const generate = (
  a: Access,
  prompt: string,
  baseBuildId: string | null,
  options: GenerateOptions = {},
) => request<Run>('/runs', a, { prompt, baseBuildId, ...options });
export type ReviewAction = 'recheck' | 'repair';
export const runReview = (a: Access, action: ReviewAction, baseBuildId: string) =>
  request<Run>('/runs', a, { action, baseBuildId });
export const chooseDesign = (a: Access, id: string, choice: Choice) =>
  request('/runs/' + encodeURIComponent(id) + '/design', a, choice);
export const restoreVersion = (a: Access, id: string, expectedHeadId: string | null) =>
  request('/versions/' + encodeURIComponent(id) + '/restore', a, { expectedHeadId });
export const publish = (a: Access, id: string) =>
  request('/versions/' + encodeURIComponent(id) + '/publish', a, {});
export const unpublish = (a: Access) => request('/unpublish', a, {});
export const cancel = (a: Access, run: Run) => request<Run>('/runs/' + run.id + '/cancel', a, {});
export type Frame = { url: string; ticket: string; channel: string };
export const preview = (a: Access, id: string, signal?: AbortSignal) =>
  request<Frame>('/builds/' + encodeURIComponent(id) + '/preview', a, { inspect: true }, signal);

// EventSource cannot attach the project header. Fetch keeps the capability out
// of the URL and allows cancellation when switching projects or reconnecting.
export async function* events(access: Access, after: number, signal: AbortSignal) {
  const response = await fetch(projectPath(access) + '/events?after=' + after, {
    headers: { ...auth(access), Accept: 'text/event-stream' },
    signal,
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get('content-type')?.startsWith('text/event-stream')
  ) {
    throw new RequestError(response.status, '暂时收不到进度。');
  }
  yield* readEvents(response.body, after);
}

export async function* readEvents(stream: ReadableStream<Uint8Array>, after: number) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let cursor = after;
  try {
    while (true) {
      // The server sends a heartbeat every 12 s. A silent half-open stream
      // must not leave the composer locked indefinitely.
      const timeout = setTimeout(() => {
        void reader.cancel().catch(() => {});
      }, 40_000);
      const { done, value } = await reader.read().finally(() => clearTimeout(timeout));
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const block = pending.slice(0, boundary.index);
        pending = pending.slice(boundary.index + boundary[0].length);
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5))
          .join('\n');
        if (!data.trim()) continue;
        const event: RunEvent = JSON.parse(data);
        if (!Number.isSafeInteger(event.seq)) throw new Error('进度格式无效。');
        if (event.seq > cursor) {
          cursor = event.seq;
          yield event;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
