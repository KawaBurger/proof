#!/bin/sh
# Validate the staged installation. Only the unprivileged configuration probe
# reads credentials. Do not start the application or change file permissions.
set -eu
if [ "$#" -eq 0 ]; then
  profile=full
elif [ "$#" -eq 1 ] && [ "$1" = "--demo-only" ]; then
  profile=demo-only
else
  echo '用法：sh deploy/check.sh [--demo-only]' >&2
  exit 2
fi
cd /opt/proof/current
test "$(id -u)" -eq 0
for command in node caddy systemd-analyze systemd-run age pg_dump; do command -v "$command" >/dev/null; done
for account in proof-web proof-runner; do
  id -nG "$account" | tr ' ' '\n' | grep -qx proof-ipc
  if id -nG "$account" | tr ' ' '\n' | grep -qx docker; then echo "服务账户不可加入 docker 组" >&2; exit 1; fi
  for path in . server node_modules dist/web deploy; do
    if runuser -u "$account" -- test -w "$path"; then echo "服务账户可写应用目录" >&2; exit 1; fi
  done
done
test -f dist/web/index.html && test -f node_modules/tsx/package.json
test ! -e .env && test ! -e .proof
test "$(stat -c '%u:%a' /etc/proof/web.env)" = "0:600"
test "$(stat -c '%u:%a' /etc/proof/hosts.env)" = "0:644"
test "$(grep -Ec '^PROOF_(STUDIO|PREVIEW|APPS)_HOST=[a-z0-9.-]+$' /etc/proof/hosts.env)" = 3
test "$(grep -Evc '^([[:space:]]*|#.*|PROOF_(STUDIO|PREVIEW|APPS)_HOST=[a-z0-9.-]+)$' /etc/proof/hosts.env || true)" = 0
test "$(grep -Ec '^PROOF_(PORT=4617|PREVIEW_PORT=4618|MODE=public|RUNNER_SOCKET=/run/proof-runner/runner.sock|STORE_ROOT=/var/lib/proof/builds)$' /etc/proof/web.env)" = 5
test -z "$(grep -E '^PROOF_(STUDIO|PREVIEW|APPS)_HOST=' /etc/proof/web.env || true)"
test "$(sha256sum /etc/proof/chromium-seccomp.json | cut -d ' ' -f1)" = af5cb69ab3e56116b85a462090d00f8873143d57e289d82f46c6a28adffd960e
systemd-run --quiet --wait --pipe --collect --service-type=exec \
  --uid=proof-web --gid=proof-web --working-directory=/opt/proof/current \
  -p EnvironmentFile=/etc/proof/hosts.env -p EnvironmentFile=/etc/proof/web.env \
  -p NoNewPrivileges=yes -p ProtectSystem=strict -p ProtectHome=yes \
  -p PrivateNetwork=yes -p PrivateTmp=yes -p LimitCORE=0 -E NODE_ENV=production \
  /usr/bin/node --import tsx --input-type=module - "$profile" <<'JS'
import {loadConfig} from './server/config.ts'
if(!['beijing','singapore'].includes(process.env.PROOF_QWEN_REGION ?? 'beijing')){
  console.error('PROOF_QWEN_REGION 只能为 beijing 或 singapore。')
  process.exit(1)
}
const c=loadConfig()
if(!c.origins||!process.env.DATABASE_URL?.trim()||c.apiPort!==4617||c.previewPort!==4618)process.exit(1)
if(process.argv[2]==='demo-only'){
  const keys=['DEEPSEEK_API_KEY','DASHSCOPE_API_KEY','PIXABAY_API_KEY']
  if(keys.some(key=>process.env[key]!=='')){
    console.error('示例模式要求三个服务的密钥配置均显式留空。')
    process.exit(1)
  }
}else if(process.argv[2]!=='full'||!c.modelConfigured||!process.env.DASHSCOPE_API_KEY?.trim()){
  console.error('完整部署需要配置 DeepSeek 和百炼密钥。')
  process.exit(1)
}
JS
caddy validate --config /etc/caddy/Caddyfile --envfile /etc/proof/hosts.env
systemd-analyze verify /etc/systemd/system/proof-web.service /etc/systemd/system/proof-runner.service
if [ "$profile" = demo-only ]; then
  echo '无密钥示例配置检查通过。开放入口前，请确认付费、出图和新任务已暂停，并验证示例与录像。'
else
  echo '静态配置检查通过，请继续验证执行服务和受邀访问。'
fi
