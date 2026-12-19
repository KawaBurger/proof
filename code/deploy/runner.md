# 独立构建与验收服务

生产工作台以 `proof-web` 运行，只能连接 `/run/proof-runner/runner.sock`。执行服务以 `proof-runner` 运行，只连接自己账户的 rootless Docker。两个账户共享 `proof-ipc` 组。执行服务不加载项目的 `.env`，没有数据库、模型、存储卷或工作台密钥。两边的应用目录、依赖和部署脚本都由管理员持有，服务账户只有读取权限。

## 上线前检查

1. 在独立 Linux 主机上为 `proof-runner` 安装 [Docker Rootless](https://docs.docker.com/engine/security/rootless/)，使用单独的主目录和用户级 Docker 服务。配置开机启动，确认该账户的 `/run/user/<UID>/docker.sock` 可用。两个服务账户都不能加入系统的 `docker` 组。不要为 Docker 打开 TCP 监听或代理。
2. 确认内核与运行时允许非特权嵌套用户命名空间，启用 seccomp，使用 cgroup v2 和 systemd，且已向该用户委托 CPU、内存和进程控制器。缺少这些条件时，rootless Docker 可能忽略资源限制。按 [Docker 的资源限制文档](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources) 核验主机。若目标机不满足条件，保留只读访问，换用合适的执行主机。不要为通过检查而关闭宿主防护。
3. 在 `/opt/proof/current` 安装锁文件中的依赖，包括 `tsx`。生产代码目录不放 `.env`、`.proof` 或备份。由管理员创建 `/etc/proof`，允许执行账户穿越目录并读取沙箱策略。Web 密钥文件仅对管理员可读，由 systemd 注入 Web 服务。不要给执行服务配置 `EnvironmentFile`。
4. 按 [执行服务单元](proof-runner.service)、[启动脚本](runner.sh) 与 [工作台单元](proof-web.service) 配置用户和目录。Docker 的用户级守护进程应当在执行服务之前就绪。工作台仅使用 `proof-ipc` 组连接业务套接字，无权写入其父目录或访问 Docker。父目录权限为 `0750`，套接字权限为 `0660`，两者属主均为 `proof-runner:proof-ipc`。

执行器设置 `ProtectHome=read-only`，让 Docker 客户端能连接 `/run/user/<UID>/docker.sock`，同时禁止它在该运行目录增删文件。各用户的运行目录应仅限各自账户访问。只读挂载仍允许连接已有 Unix 套接字，因此另用 `InaccessiblePaths` 隐藏 `/home`、`/root`、系统 Docker 套接字、工作台数据和密钥文件。工作台保留 `ProtectHome=yes`，看不到 `/run/user`。两个服务都保留 `ProtectSystem=strict`。

在 `proof-runner` 自己的登录会话中执行以下命令。首次部署或更新镜像前先停止新任务，记下当前镜像 ID。镜像必须构建在该账户自己的守护进程中。

```sh
set -eu
cd /opt/proof/current
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"
unset DOCKER_CONTEXT
test "$(stat -c '%u:%a' "$XDG_RUNTIME_DIR")" = "$(id -u):700"
test "$(loginctl show-user proof-runner -p Linger --value)" = yes
systemctl --user is-enabled docker.service
systemctl --user is-active docker.service
test -S "$XDG_RUNTIME_DIR/docker.sock"
docker info --format '{{json .SecurityOptions}} {{.CgroupVersion}} {{.CgroupDriver}} {{.MemoryLimit}} {{.PidsLimit}} {{.CPUCfsQuota}}'
cat "/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service/cgroup.controllers"
docker build -t proof-react-builder:1 executor
docker build -t proof-verifier:1 verifier
docker image inspect --format '{{.Id}}' proof-react-builder:1 proof-verifier:1
```

由管理员在已审核的发布目录中生成沙箱策略。此步骤下载 [Playwright 1.66.1 的 seccomp 模板](https://github.com/microsoft/playwright/blob/v1.66.1/utils/docker/seccomp_profile.json)，校验 SHA-256 后生成固定配置。离线安装时可将原始模板文件路径作为脚本的第一个参数。运行服务期间无需下载策略。

```sh
set -eu
cd /opt/proof/current
policy=$(mktemp)
trap 'rm -f "$policy"' EXIT
node server/runner/prepare-seccomp.mjs > "$policy"
install -o root -g proof-ipc -m 0640 "$policy" /etc/proof/chromium-seccomp.json
install -o root -g root -m 0644 deploy/proof-runner.service /etc/systemd/system/proof-runner.service
systemctl daemon-reload
systemd-analyze verify /etc/systemd/system/proof-runner.service
systemctl enable proof-runner.service
systemctl restart proof-runner.service
systemctl show proof-runner.service -p ProtectHome -p ProtectSystem -p InaccessiblePaths
```

[Playwright 的沙箱配置](https://playwright.dev/docs/docker#crawling-and-scraping)允许创建用户命名空间。这里额外允许 Chromium 在子命名空间里执行 `chroot`，父命名空间依然移除全部 capabilities。`clone3` 返回 ENOSYS，glibc 可使用 `clone`。执行服务验证生成文件的属主、权限和摘要，随后用固定空白项目启动一次新浏览器。每次验收在加载代码前核对渲染进程的 PID 命名空间深度、额外 seccomp 过滤器、禁止提权标记和空 capabilities。旧镜像、策略不匹配或沙箱不可用都会拒绝执行。

## 无密钥复测

核对上一步服务的实际配置，确认 `ProtectHome=read-only`、`ProtectSystem=strict` 和禁止访问的目录均已生效。等待本次启动的 `journalctl -u proof-runner.service -b` 记录「隔离执行服务已就绪」。若用户会话中的 Docker 可用而执行服务一直重启，先检查是否有旧的 systemd 覆盖配置隐藏了 `/run/user`，再核对 Docker 的 rootless、seccomp 及资源限制。不要给工作台授予 Docker 权限。

部署后、接入流量前，从应用目录以工作台账户运行以下命令。测试必须在 Linux 目标机通过，开发机的 Docker 测试不能覆盖账户权限和服务管理器。

```sh
cd /opt/proof/current
sudo -u proof-web env -i PATH=/usr/bin:/bin NODE_ENV=production \
  PROOF_RUNNER_SOCKET=/run/proof-runner/runner.sock \
  /usr/bin/node --import tsx server/runner/smoke.ts
```

成功时输出 `ok: true`、构建摘要、截图与录像字节数和时长。脚本会检查工作台无 Docker 权限，构建咖啡示例，核对加购金额从 0 元变为 26 元，并让容器解码检查整段录像。无需访问数据库和付费接口。失败时先确认执行服务的日志和主机条件。回滚时先停接新任务，以发布清单中的两个镜像 ID 恢复固定标签，恢复对应代码和策略后重启执行服务并重新复测。

## 接口与故障边界

- 设置 `NODE_ENV=production`、`PROOF_MODE=public` 或显式指定 `PROOF_RUNNER_SOCKET` 的工作台只通过 Unix 套接字执行。生产启动检查拒绝 root、Docker 环境变量、可写的 Docker 套接字、同账户运行或不安全的业务套接字。执行服务离线时可继续读取已有内容，构建和验收不会改用本地 Docker。
- 一条连接只承载一次就绪检查、一次构建或一次浏览器会话。服务端按固定结构重新校验消息，拒绝额外字段和流水线请求。单条首包上限为 4 MiB 加 4 KiB，后续动作上限为 4 KiB。源码最多 64 个文件、总计 1 MiB，HTML 最多 2 MiB。客户端不能指定镜像、启动参数、环境变量、挂载、目标 URL、脚本操作或沙箱开关。
- 同时最多 8 条连接、1 个执行任务。构建运行时间最多 60 秒，会话最多 5 分钟、40 个浏览器动作。断连、超时、取消和正常停止会清理本次容器。主机断电、强制终止或 Docker 无响应后，运维需核对该专用守护进程中的遗留容器，确认归属后再处理。
- 未选择独立执行服务的本地开发流程沿用现有 Docker 配置，使用本地演示参数。此模式不接入公网。
