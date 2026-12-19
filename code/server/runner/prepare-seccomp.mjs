// Run once when provisioning the host. The service never downloads policy.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const url =
  'https://raw.githubusercontent.com/microsoft/playwright/v1.66.1/utils/docker/seccomp_profile.json';
const source = process.argv[2]
  ? await readFile(process.argv[2], 'utf8')
  : await (await fetch(url, { signal: AbortSignal.timeout(20_000) })).text();
if (
  createHash('sha256').update(source).digest('hex') !==
  'cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849'
)
  throw new Error('Playwright seccomp 模板校验失败。');
const policy = JSON.parse(source);
// Chromium chroots inside its new user namespace. Docker drops every
// capability in the parent namespace, including CAP_SYS_CHROOT.
policy.syscalls[0].names.push('chroot');
// Let glibc fall back to clone() without accepting unfilterable clone3 args.
policy.syscalls.push({ names: ['clone3'], action: 'SCMP_ACT_ERRNO', errnoRet: 38 });
process.stdout.write(JSON.stringify(policy) + '\n');
