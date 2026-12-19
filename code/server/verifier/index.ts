import { connectRunner, runnerReady, useRunner } from '../runner/client.js';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { z } from 'zod';

const exec = promisify(execFile);
export const VERIFIER_IMAGE = 'proof-verifier:1';

export const verifierFlags = Object.freeze([
  '--pull=never',
  '--init',
  '--read-only',
  '--network=none',
  '--ipc=private',
  '--shm-size=96m',
  '--user=1000:1000',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--memory=896m',
  '--memory-swap=896m',
  '--cpus=1.5',
  '--pids-limit=160',
  '--ulimit=nofile=1024:1024',
  '--tmpfs=/tmp:size=160m,rw,nosuid,nodev,noexec',
  '--log-driver=none',
]);

function dockerEnv() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'HOME',
    'PATH',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'DOCKER_CONFIG',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export const seccompPath = '/etc/proof/chromium-seccomp.json';
export const sandboxFlags = Object.freeze([...verifierFlags, '--security-opt=seccomp=' + seccompPath]);

export function verifierReady(): Promise<boolean> {
  return useRunner() ? runnerReady('verifier') : dockerVerifierReady(false);
}

// Never send project HTML to an old verifier image that predates the sandbox.
// Start the exact inspected image, even if a tag is replaced concurrently.
async function verifierImage(sandbox: boolean) {
  const format = sandbox ? '{{.Id}} {{index .Config.Labels "proof.verifier.sandbox"}}' : '{{.Id}}';
  const { stdout } = await exec('docker', ['image', 'inspect', '--format', format, VERIFIER_IMAGE], {
    env: dockerEnv(),
    timeout: 3500,
    maxBuffer: 8192,
  });
  const [id, label] = stdout.trim().split(' ');
  if (!/^sha256:[0-9a-f]{64}$/.test(id) || (sandbox && label !== 'v1')) throw new VerifierError('session');
  return id;
}

export async function dockerVerifierReady(sandbox: boolean): Promise<boolean> {
  try {
    await verifierImage(sandbox);
    return true;
  } catch {
    return false;
  }
}

const id = z.string().regex(/^e[0-9]{1,8}$/);
const observation = z.strictObject({
  text: z.string().max(16_000),
  controls: z
    .array(
      z.strictObject({
        id,
        role: z.string().max(36),
        name: z.string().max(240),
        disabled: z.literal(true).optional(),
        value: z.string().max(400).optional(),
      }),
    )
    .max(100),
});
export const actionSchema = z.strictObject({
  kind: z.enum(['click', 'fill', 'select', 'press', 'observe']),
  id: id.optional(),
  value: z.string().max(500).optional(),
});
export type Observation = z.infer<typeof observation>;
export type Action = z.infer<typeof actionSchema>;
const visualDetails = {
  overflow: '页面存在横向滚动，首屏内容超出窗口右侧。',
  missing_image: '首屏有图片加载失败，图片区域未显示有效内容。',
  blocked_control: '可用按钮被固定区域遮挡，无法直接点击。',
  blank: '首屏没有可见的文字、图片或可操作内容。',
};
const unit = z.number().int().min(0).max(1000);
const visualBox = z
  .strictObject({ x: unit, y: unit, w: unit.positive(), h: unit.positive() })
  .refine(({ x, y, w, h }) => x + w <= 1000 && y + h <= 1000);
const visualIssue = z.strictObject({
  kind: z.enum(['overflow', 'missing_image', 'blocked_control', 'blank']),
  box: visualBox.optional(),
});
const visualFrame = <T extends 'desktop' | 'mobile'>(view: T) =>
  z.strictObject({
    view: z.literal(view),
    screenshot: z.string(),
    sensitive: z.boolean().optional(),
    issues: z.array(visualIssue).max(8),
  });
const visualFrames = z.tuple([visualFrame('desktop'), visualFrame('mobile')]);
export type VisualCapture = {
  view: 'desktop' | 'mobile';
  screenshot: Buffer;
  sensitive?: boolean;
  issues: (z.infer<typeof visualIssue> & { detail: string })[];
};
export type Checkpoint = {
  observation: Observation;
  screenshot: Buffer;
  sensitive?: boolean;
};
export interface Session {
  observe(): Promise<Observation>;
  checkpoint?(): Promise<Checkpoint>;
  act(
    action: Action,
  ): Promise<{ observation: Observation; atMs: number; screenshot: Buffer; sensitive?: boolean }>;
  visual?(): Promise<VisualCapture[]>;
  finish(): Promise<{ video: Buffer; durationMs: number }>;
  close(): Promise<void>;
}

export class VerifierError extends Error {
  constructor(readonly code: 'target' | 'session' | 'media' | 'limit' | 'cancelled') {
    super(
      {
        target: '未找到可操作的页面控件。',
        session: '独立验收浏览器不可用，请检查 Docker 与验收镜像。',
        media: '录屏生成或解码检查失败。',
        limit: '验收已达到操作或时间限制。',
        cancelled: '验收已停止。',
      }[code],
    );
  }
}

const maxVideo = 16 * 1024 * 1024;
const maxFrame = 4 * 1024 * 1024;
const replyLimit = Math.ceil(maxVideo / 3) * 4 + 1024 * 1024;
const frame = z.strictObject({
  observation,
  atMs: z.number().int().nonnegative(),
  screenshot: z.string(),
  sensitive: z.boolean().optional(),
});
const checkpointFrame = frame.omit({ atMs: true });
const movie = z.strictObject({ durationMs: z.number().int().positive().max(90_000), video: z.string() });
const png = Buffer.from('89504e470d0a1a0a', 'hex');
const webm = Buffer.from('1a45dfa3', 'hex');

function binary(base64: string, magic: Buffer, maxBytes: number) {
  const bytes = Buffer.from(base64, 'base64');
  if (
    bytes.length <= magic.length ||
    bytes.length > maxBytes ||
    !bytes.subarray(0, magic.length).equals(magic)
  ) {
    throw new VerifierError('media');
  }
  return bytes;
}

function screenshotFor(base64: string, width: number, height: number) {
  const bytes = binary(base64, png, maxFrame);
  if (
    bytes.length < 33 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR' ||
    bytes.readUInt32BE(16) !== width ||
    bytes.readUInt32BE(20) !== height
  )
    throw new VerifierError('media');
  return bytes;
}

// Only one outstanding request. A container receives the compiled bytes and
// typed browser operations over stdin, never a filesystem path, URL or key.
function validate(html: string, signal: AbortSignal) {
  if (typeof html !== 'string' || !html || Buffer.byteLength(html) > 2 * 1024 * 1024)
    throw new VerifierError('limit');
  if (signal.aborted) throw new VerifierError('cancelled');
}

export async function openVerifier(html: string, signal: AbortSignal): Promise<Session> {
  if (!useRunner()) return openInDocker(html, signal, false);
  validate(html, signal);
  const link = await connectRunner(signal).catch(() => {
    throw new VerifierError(signal.aborted ? 'cancelled' : 'session');
  });
  let done = false;
  const close = async () => {
    if (done) return;
    done = true;
    try {
      await link.request({ op: 'close' }, 128, 15_000);
    } catch {
      // A disconnected client also cancels the worker's operation.
    } finally {
      link.close();
    }
  };
  async function send<T>(payload: object, schema: z.ZodType<T>, timeout = 15_000): Promise<T> {
    try {
      const reply = (await link.request(payload, replyLimit, timeout)) as { error?: string };
      if ('op' in payload && payload.op === 'finish') {
        done = true;
        link.close();
      }
      if (reply?.error === 'target' || reply?.error === 'limit' || reply?.error === 'media')
        throw new VerifierError(reply.error);
      return schema.parse(reply);
    } catch (error) {
      if (error instanceof VerifierError && error.code === 'target') throw error;
      link.close();
      if (error instanceof VerifierError) throw error;
      throw new VerifierError(signal.aborted ? 'cancelled' : 'session');
    }
  }
  await send({ op: 'start', html }, z.strictObject({ ready: z.literal(true) }), 40_000);
  return sessionFor(send, close);
}

export async function openInDocker(html: string, signal: AbortSignal, sandbox: boolean): Promise<Session> {
  validate(html, signal);
  const name = `proof-verify-${process.pid}-${randomUUID()}`;
  const opts = { env: dockerEnv(), timeout: 12_000, maxBuffer: 8192, killSignal: 'SIGKILL' as const };
  const remove = () =>
    exec('docker', ['rm', '-f', name], opts).then(
      () => {},
      () => {},
    );
  try {
    const image = sandbox ? await verifierImage(true) : VERIFIER_IMAGE;
    const args = sandbox ? [...sandboxFlags, image] : [...verifierFlags, image, '--local-demo'];
    await exec('docker', ['create', '--rm', '-i', '--name', name, ...args], opts);
  } catch {
    await remove();
    throw new VerifierError('session');
  }
  if (signal.aborted) {
    await remove();
    throw new VerifierError('cancelled');
  }
  const child = spawn('docker', ['start', '-ai', name], { env: opts.env, stdio: ['pipe', 'pipe', 'ignore'] });
  let closing: Promise<void> | undefined;
  let waiting: ((value: unknown, error?: VerifierError) => void) | undefined;
  let chunks: Buffer[] = [],
    length = 0;
  const expire = setTimeout(() => void closeWith('limit'), 300_000);
  const abort = () => void closeWith('cancelled');
  function closeWith(code: VerifierError['code'] = 'session') {
    if (closing) return closing;
    clearTimeout(expire);
    signal.removeEventListener('abort', abort);
    waiting?.(null, new VerifierError(code));
    child.stdin.destroy();
    child.kill('SIGKILL');
    closing = remove();
    return closing;
  }
  const fail = () => void closeWith();
  signal.addEventListener('abort', abort, { once: true });
  child.on('error', fail);
  child.on('close', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stdout.on('data', (data: Buffer) => {
    length += data.length;
    if (!waiting || length > replyLimit) return fail();
    chunks.push(data);
    const end = data.indexOf(10);
    if (end === -1) return;
    if (end !== data.length - 1) return fail();
    try {
      const reply = JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
      chunks = [];
      length = 0;
      if (reply.error) {
        const code =
          reply.error === 'target' || reply.error === 'media' || reply.error === 'limit'
            ? reply.error
            : 'session';
        waiting(null, new VerifierError(code));
      } else waiting(reply);
    } catch {
      fail();
    }
  });

  async function send<T>(payload: object, schema: z.ZodType<T>, timeout = 12_000): Promise<T> {
    if (signal.aborted) throw new VerifierError('cancelled');
    if (closing || waiting) throw new VerifierError('session');
    const value = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => void closeWith('limit'), timeout);
      waiting = (value, error) => {
        waiting = undefined;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      child.stdin.write(JSON.stringify(payload) + '\n');
    });
    const result = schema.safeParse(value);
    if (!result.success) {
      await closeWith();
      throw new VerifierError('session');
    }
    return result.data;
  }

  try {
    const ready = sandbox
      ? z.strictObject({ ready: z.literal(true), sandbox: z.literal(true) })
      : z.strictObject({ ready: z.literal(true) });
    await send({ op: 'start', html }, ready, 20_000);
  } catch (error) {
    await closeWith();
    throw error;
  }
  return sessionFor(send, () => closeWith());
}

function sessionFor(
  send: <T>(payload: object, schema: z.ZodType<T>, timeout?: number) => Promise<T>,
  close: () => Promise<void>,
): Session {
  let captured = false,
    checkpoints = 0;
  return {
    observe: () => send({ op: 'observe' }, observation),
    async checkpoint() {
      if (++checkpoints > 12) throw new VerifierError('limit');
      const result = await send({ op: 'checkpoint' }, checkpointFrame);
      return { ...result, screenshot: screenshotFor(result.screenshot, 960, 800) };
    },
    async act(action) {
      const parsed = actionSchema.safeParse(action);
      if (!parsed.success) throw new VerifierError('target');
      const result = await send({ op: 'act', action: parsed.data }, frame);
      return { ...result, screenshot: binary(result.screenshot, png, maxFrame) };
    },
    async visual() {
      if (captured) throw new VerifierError('limit');
      captured = true;
      const frames = await send({ op: 'visual' }, visualFrames, 32_000);
      return frames.map(({ view, screenshot, issues, ...flags }) => {
        const [width, height] = view === 'desktop' ? [1440, 900] : [390, 844];
        return {
          view,
          screenshot: screenshotFor(screenshot, width, height),
          ...flags,
          issues: issues.map((issue) => ({ ...issue, detail: visualDetails[issue.kind] })),
        };
      });
    },
    async finish() {
      try {
        const result = await send({ op: 'finish' }, movie, 25_000);
        return { ...result, video: binary(result.video, webm, maxVideo) };
      } finally {
        await close();
      }
    },
    close,
  };
}
