import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dockerBuilderReady } from '../executor/index.js';
import { openInDocker, seccompPath } from '../verifier/index.js';
import { startRunner } from './service.js';
import { socketPath } from './transport.js';

// Log the failing stage only, never command output, paths or environment.
let stage = '运行账户与环境';
async function main() {
  process.umask(0o077);
  const path = socketPath();
  const uid = process.getuid?.();
  if (
    process.platform !== 'linux' ||
    !uid ||
    process.env.DOCKER_HOST !== `unix:///run/user/${uid}/docker.sock` ||
    Object.keys(process.env).some(
      (key) =>
        process.env[key] &&
        /^(?:DATABASE_URL|POSTGRES_.*|.*(?:API_KEY|TOKEN|PASSWORD|SECRET)|DOCKER_(?!HOST$).*)$/.test(key),
    )
  )
    throw new Error('runner environment');
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'HOME', 'DOCKER_HOST', 'PROOF_RUNNER_SOCKET'].includes(key)) delete process.env[key];
  }
  // Ignore any login context, credentials or proxy defaults from ~/.docker.
  process.env.DOCKER_CONFIG = '/var/empty/proof-runner';
  stage = 'rootless Docker、seccomp 和 cgroup 资源限制';
  const { stdout } = await promisify(execFile)(
    'docker',
    [
      'info',
      '--format',
      '{{json .SecurityOptions}} {{.CgroupVersion}} {{.CgroupDriver}} {{.MemoryLimit}} {{.PidsLimit}} {{.CPUCfsQuota}}',
    ],
    { timeout: 5000, maxBuffer: 4096 },
  );
  if (
    !stdout.includes('"name=rootless"') ||
    !stdout.includes('"name=seccomp') ||
    !stdout.trim().endsWith(' 2 systemd true true true')
  )
    throw new Error('rootless docker');
  stage = 'Chromium seccomp 文件权限和摘要';
  const stat = await lstat(seccompPath);
  if (
    !stat.isFile() ||
    stat.uid !== 0 ||
    stat.mode & 0o022 ||
    stat.size > 64 * 1024 ||
    createHash('sha256')
      .update(await readFile(seccompPath))
      .digest('hex') !== 'af5cb69ab3e56116b85a462090d00f8873143d57e289d82f46c6a28adffd960e'
  )
    throw new Error('seccomp profile');
  stage = '构建镜像';
  if (!(await dockerBuilderReady())) throw new Error('builder');
  // Fail closed on an out-of-date image or a host without nested sandbox support.
  stage = '验收镜像与 Chromium 沙箱';
  const probe = await openInDocker('<!doctype html><main>Proof</main>', AbortSignal.timeout(40_000), true);
  await probe.close();
  stage = '执行服务目录与套接字';
  const runner = await startRunner(path);
  console.log('隔离执行服务已就绪。');
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await runner.close();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch(() => {
  console.error('执行服务启动失败，请检查' + stage + '。');
  process.exitCode = 1;
});
