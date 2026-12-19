import { connectRunner, runnerReady, useRunner } from '../runner/client.js';
import { encodeSources, isSourcePath } from '../snapshots.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const BUILDER_IMAGE = 'proof-react-builder:1';
const maxHtml = 2 * 1024 * 1024;

type ErrorCode =
  | 'invalid_source'
  | 'compile_failed'
  | 'timeout'
  | 'cancelled'
  | 'output_limit'
  | 'executor_unavailable';

export class BuildError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BuildError';
  }
}

function unavailable() {
  return new BuildError('executor_unavailable', '隔离构建失败，请检查 Docker 服务、资源限制与构建镜像。');
}

function dockerEnv() {
  // Do not forward the platform environment to the CLI or container.
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'HOME',
    'DOCKER_HOST',
    'DOCKER_TLS_VERIFY',
    'DOCKER_CERT_PATH',
    'DOCKER_CONFIG',
    'DOCKER_CONTEXT',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function isBuilderReady(): Promise<boolean> {
  return useRunner() ? runnerReady('builder') : dockerBuilderReady();
}

export async function dockerBuilderReady(): Promise<boolean> {
  try {
    await exec('docker', ['image', 'inspect', '--format', '{{.Id}}', BUILDER_IMAGE], {
      env: dockerEnv(),
      timeout: 3000,
      maxBuffer: 8192,
    });
    return true;
  } catch {
    return false;
  }
}

function encode(files: Record<string, string>) {
  try {
    return encodeSources(files);
  } catch {
    throw new BuildError(
      'invalid_source',
      '请检查 src/App.tsx、文件路径与源码大小。最多 64 个文件，共 1 MiB。',
    );
  }
}

// No project bind mounts, injected environment variables or Docker socket.
export const isolationFlags = Object.freeze([
  '--pull=never',
  '--read-only',
  '--network=none',
  '--ipc=none',
  '--user=1000:1000',
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--memory=256m',
  '--memory-swap=256m',
  '--cpus=1',
  '--pids-limit=64',
  '--ulimit=nofile=256:256',
  '--tmpfs=/tmp:size=16m,rw,nosuid,nodev,noexec',
  '--log-driver=none',
]);

function output(raw: string) {
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    throw unavailable();
  }
  if (result?.error === 'output_limit') throw new BuildError('output_limit', '构建产物超过 2 MiB。');
  if (result?.error) {
    const { file, line, column } = result;
    const location =
      typeof file === 'string' && isSourcePath(file) && Number.isInteger(line) && Number.isInteger(column)
        ? `${file}:${line}:${column} `
        : '';
    const message =
      result.error === 'invalid_import'
        ? '请只引用项目中的相对路径、React 或 React DOM 客户端。'
        : '请检查组件语法、导入和默认导出。';
    throw new BuildError('compile_failed', location + message);
  }
  return verifiedHTML(result?.html);
}

function verifiedHTML(html: unknown) {
  if (typeof html !== 'string' || !html.startsWith('<!doctype html>')) throw unavailable();
  if (Buffer.byteLength(html) > maxHtml) throw new BuildError('output_limit', '构建产物超过 2 MiB。');
  return Object.freeze({ digest: createHash('sha256').update(html).digest('hex'), html });
}

export interface BuildRequest {
  files: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function validate({ files, signal, timeoutMs = 15_000 }: BuildRequest) {
  const payload = encode(files);
  if (signal?.aborted) throw new BuildError('cancelled', '构建已取消。');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new BuildError('invalid_source', '构建时限应在 1 到 60000 毫秒之间。');
  }
  return { payload, signal, timeoutMs };
}

export async function buildApp(request: BuildRequest) {
  if (!useRunner()) return buildInDocker(request);
  const { payload, signal, timeoutMs } = validate(request);
  try {
    const link = await connectRunner(signal);
    try {
      const reply = (await link.request(
        { op: 'build', files: JSON.parse(payload), timeoutMs },
        maxHtml * 2 + 4096,
        timeoutMs + 25_000,
      )) as { error?: string; message?: string; html?: string };
      if (reply?.error) {
        const { error, message } = reply;
        if (
          ['invalid_source', 'compile_failed', 'timeout', 'cancelled', 'output_limit'].includes(error) &&
          typeof message === 'string' &&
          message.length <= 256
        )
          throw new BuildError(error as ErrorCode, message);
        throw unavailable();
      }
      return verifiedHTML(reply?.html);
    } finally {
      link.close();
    }
  } catch (error) {
    if (signal?.aborted) throw new BuildError('cancelled', '构建已取消。');
    if (error instanceof BuildError) throw error;
    throw unavailable();
  }
}

export async function buildInDocker(request: BuildRequest) {
  const { payload, signal, timeoutMs } = validate(request);
  const name = 'proof-build-' + randomUUID();
  const opts = { env: dockerEnv(), maxBuffer: 8192, timeout: 10_000, killSignal: 'SIGKILL' as const };
  // Claim a container before starting it. If the CLI is interrupted, removing
  // this exact name also terminates the daemon-side process.
  let completed = false;
  let deadline: AbortSignal | undefined;
  try {
    await exec('docker', ['create', '--rm', '-i', '--name', name, ...isolationFlags, BUILDER_IMAGE], opts);
    if (signal?.aborted) throw new BuildError('cancelled', '构建已取消。');
    deadline = AbortSignal.timeout(timeoutMs);
    const running = exec('docker', ['start', '-ai', name], {
      ...opts,
      timeout: 0,
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      maxBuffer: maxHtml * 2 + 4096,
      encoding: 'utf8',
    });
    // Docker may close stdin early on a resource limit or cancellation.
    running.child.stdin?.on('error', () => {}).end(payload);
    const { stdout } = await running;
    completed = true; // --rm handles normal container exits, including compilation diagnostics.
    if (signal?.aborted) throw new BuildError('cancelled', '构建已取消。');
    return output(stdout);
  } catch (err) {
    if (err instanceof BuildError) throw err;
    if (signal?.aborted) throw new BuildError('cancelled', '构建已取消。');
    if (deadline?.aborted) throw new BuildError('timeout', '构建超时，执行已停止。');
    if ((err as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new BuildError('output_limit', '构建输出超过限制。');
    }
    // Do not expose Docker diagnostics, host paths or compiler stderr to callers.
    throw unavailable();
  } finally {
    if (!completed) await exec('docker', ['rm', '-f', name], opts).catch(() => {});
  }
}
