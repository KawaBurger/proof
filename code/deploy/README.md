# Proof 单机部署与撤销指南

本指南适用于一台全新的专用 Linux 主机。准备资源时可参考[服务器与域名配置](purchase.md)。已有实例请先检查服务、数据和凭据，保留可回滚的版本。

本地命令以仓库的 `code/` 为工作目录。部署包解压后直接包含 `package.json`、`deploy/` 和各服务目录，服务器上的命令以解压目录或指定的安装目录为基准。

## 选择运行方式

| PROOF_MODE | 使用场景 | 权限与限制 |
| --- | --- | --- |
| local | [本机开发](../README.md#在本机试用) | 默认仅回环。直接使用开发机 Docker，跳过邀请和全站费用保护。严禁公网转发 |
| invite | 本机演练 | 仍只允许回环，启用邀请、频次和预算。建议使用单独数据库和存储目录。修改本机配置并重启后，用 `npm run ops -- demo` 和 `npm run ops -- invite` 测试 |
| public | 专用服务器 | 仅通过三个 HTTPS 入口访问。工作台与执行器必须分属不同账户，不能回退到本地 Docker |

不发邀请时访客只能操作预先生成的咖啡页面、观看已有验收录像和浏览持有链接的公开作品。访客打开示例无需启动容器或访问模型。验收录像来自操作者预先运行的固定检查。用户自己的任务会独立构建和验收。

## 发布包与主机准备

1. 在开发机的 `code/` 目录执行 `npm run bundle`。按[源文件清单](source-files.txt)逐文件打包，拒绝符号链接、已配置的密钥和意外的归档条目。先人工审阅清单和改动。只传输输出的 `.tgz` 与 `.sha256`，通过可信渠道对照摘要。不要复制本机工作目录、环境文件或本机数据库。脚本输出在 `.proof/releases/`。增删源码时同步更新清单。
2. 目标环境为 Ubuntu 24.04 x86_64，使用 systemd、cgroup v2、Node.js 22.22 或兼容版本（`/usr/bin/node`）、npm、PostgreSQL 17 及其客户端、Caddy 2、rootless Docker、Python 3 和 age。只允许管理员固定 IP 通过密钥访问 SSH。云防火墙和主机防火墙同时限制来源。开放网站时仅增加 TCP 80、443。不要放通 4617、4618、5432、Docker API 或调试端口。IPv6 也要检查。
3. 在专用主机为 Web 和执行器创建账户。以下示例在首次安装时由管理员执行。打开网站前完成所有本地检查。执行账户需独立主目录、subuid/subgid 范围和用户服务，两个账户都不加入 docker 组。

```sh
groupadd --system proof-ipc
useradd --system --user-group --no-create-home --home-dir /var/lib/proof --shell /usr/sbin/nologin proof-web
useradd --create-home --user-group --shell /bin/bash proof-runner
usermod -aG proof-ipc proof-web
usermod -aG proof-ipc proof-runner
loginctl enable-linger proof-runner
install -d -o root -g root -m 0755 /etc/proof /opt/proof /var/empty/proof-runner
install -d -o proof-web -g proof-web -m 0700 /var/lib/proof
```

在普通构建账户的独立临时目录中执行 `sha256sum -c proof-<摘要>.tgz.sha256`，确认摘要与开发机相符。解压至空目录后执行 `npm ci --include=dev` 和 `npm run build`。运行时需要 tsx。不要在安装依赖时注入密钥。管理员审阅后将成品及依赖安装到 `/opt/proof/current`，代码、依赖和目录由 root 持有，服务账户只读。新版本使用另一目录，保留上一个已验证的版本和两个镜像 ID。不要在生产机运行本机开发命令 `npm run setup`。

## 数据、密钥与三个来源

用独立的 PostgreSQL 非超级用户持有专用数据库，使用默认 public schema。只监听本机，限制 pg_hba 允许的数据库、账户和来源。用交互方式设置随机密码，数据库 URL 中的特殊字符要编码。首次安装可用 `sudo -u postgres createuser --pwprompt --no-superuser --no-createdb --no-createrole proof_app`，再用 `sudo -u postgres createdb --owner=proof_app proof`。Web 启动时自动迁移。数据库、`/var/lib/proof/builds` 和 Caddy 证书数据目录应跨重启保留。

配置三个不同主机名，分别指向同一主机。只设置可达的 A 或 AAAA 记录，先使用直接 DNS 解析。不要额外套未经配置的反向代理。公网来源和客户端 IP 由本机 Caddy 覆盖写入，Web 拒绝错误的来源和主机。不要给不可信的本机用户或其他租户访问这台主机的权限。

| 示例 | 职责 | 允许的入口 |
| --- | --- | --- |
| studio.example.com | 工作台、项目与记录 | Web 和 API，回环 4617 |
| preview.example.com | 临时预览和公开示例 | /i/、/p/、/showcase，回环 4618 |
| apps.example.com | 已发布成品 | /app/，回环 4618 |

以下命令只用于全新主机。先停止发行版默认的 Caddy 站点。已有服务应保留旧配置并单独评估变更。

```sh
cd /opt/proof/current
systemctl stop caddy
install -o root -g root -m 0644 deploy/hosts.env.example /etc/proof/hosts.env
install -o root -g root -m 0600 deploy/web.env.example /etc/proof/web.env
install -o root -g root -m 0644 deploy/Caddyfile /etc/caddy/Caddyfile
install -d -m 0755 /etc/systemd/system/caddy.service.d
install -m 0644 deploy/caddy-override.conf /etc/systemd/system/caddy.service.d/proof.conf
install -m 0644 deploy/proof-web.service /etc/systemd/system/proof-web.service
```

- [hosts.env](hosts.env.example) 只填三个小写域名，不带协议、路径和端口。它会由 Caddy 和 Web 共同读取。
- [web.env](web.env.example) 由 systemd 单独注入 Web 和受限运维命令。在受控终端直接编辑，填写数据库 URL、全新的 DeepSeek 和百炼凭证。将 `PROOF_QWEN_REGION` 设为 `beijing`（默认）或 `singapore`，并使用[同一地域的百炼密钥](https://help.aliyun.com/zh/model-studio/base-url)。更换地域时先暂停生图，核实当前无任务运行，同步替换地域和对应密钥，再做预检并重启工作台。确认新端点鉴权和预算后恢复生图。Pixabay 可留空。使用专用低额度密钥，启用服务商侧余额告警和可用的消费限制。撤销曾通过聊天等渠道分享的密钥。不要把值写入命令参数、代码、Caddy、执行服务、日志或前端构建变量。
- 运行期间只有平台服务调用模型和获准的图片接口。生成项目在断网、无宿主目录挂载的容器内编译和验收。共用内核仍有风险。公网只给受邀人员开放创建能力，保留主机安全更新和云防护。

## 先验收执行器，再开放访问

按[独立构建与验收服务](runner.md)安装用户级 Docker、构建镜像、配置校验过的 seccomp 策略和 systemd 单元，并以 Web 账户跑完无密钥点单、截图、录像和解码复测。检查失败时保持入口关闭，禁止降低隔离级别。确认上一步已安装执行器单元，然后由管理员执行以下命令。

**等待域名或模型密钥期间可以先做离线验收。** 此时在 web.env 中显式保留三个空的 API 密钥字段，把下方预检替换成 `sh deploy/check.sh --demo-only`。示例和录像生成后停在 status，不启动 Caddy。日后填好生产密钥再运行完整预检，重启 Web 并复核开关。无密钥和完整模式都需要等服务启动、数据库迁移完成后再执行管理命令。

```sh
cd /opt/proof/current
systemctl daemon-reload
sh deploy/check.sh
systemctl enable --now proof-web.service
sh deploy/ops.sh status
sh deploy/ops.sh switch paid off
sh deploy/ops.sh switch images off
sh deploy/ops.sh switch tasks off
sh deploy/ops.sh limits 200 1000 3000
sh deploy/ops.sh demo
sh deploy/ops.sh status
```

核对付费、出图和新任务均已停用，只有已确认需要对外提供服务且 DNS 已就绪时才执行下面两条命令。

```sh
systemctl enable caddy
systemctl restart caddy
```

检查工作台与执行服务状态后再开放 80、443，让 [Caddy 自动签发证书](https://caddyserver.com/docs/automatic-https)。管理接口已关闭，更新前执行 `caddy validate --config /etc/caddy/Caddyfile --envfile /etc/proof/hosts.env`，通过后用 restart 生效。默认不记录请求与代理错误详情，避免把链接及凭证写入日志。使用健康页和服务状态排查问题。

1. 从外网打开工作台的 `/api/health`，确认 ready、verifier、online 为真，access 为 guest。试用示例并播放录像，确认匿名请求不能创建项目，预览与成品域名不能访问工作台 API。
2. 使用下方命令打开新任务和付费开关，创建一个短期测试邀请。在新浏览器里用非敏感需求执行选稿、生成、点选修改、验收、发布与撤销。另一浏览器应无法读取私有项目。测试停用开关、撤销与额度，比较服务商账单和本地记录。
3. 重启主机后复测执行器、健康页、历史版本和录像。核对磁盘空间、内存峰值与外网访问。按[备份恢复指南](recovery.md)从实际异地副本进行隔离还原和录像播放。记录版本、镜像 ID、耗时与问题，确认后再发正式邀请。

## 体验链接与消费开关

下面是独立操作示例，按需执行。管理命令仅在服务器本地运行，没有管理 HTTP 路由。

```sh
cd /opt/proof/current
sudo sh deploy/ops.sh status
sudo sh deploy/ops.sh switch tasks on
sudo sh deploy/ops.sh switch paid on
sudo sh deploy/ops.sh switch images on
sudo sh deploy/ops.sh invite 72 5 30
```

邀请默认有效 72 小时，可有 5 个活跃浏览器会话，合计 30 次任务。命令只打印链接文件路径与到期时间。文件位于 `/var/lib/proof/invites/`，权限 0600。私下交付后删除该文件，删除文件不会撤销邀请。链接可以重复访问，浏览器打开时清除地址栏片段，用安全的 HttpOnly Cookie 保持会话，最久 24 小时且不超过邀请期限。数据库只留凭证摘要。

同一邀请的所有浏览器共用滚动 1 小时 5 次任务、24 小时 15 次任务及 20 个新项目的限制。全站仅一项任务可执行或等待用户答复。邀请过期、撤销或等待逾 20 分钟后，后台会回收等待任务。项目凭证独立保存在原浏览器。邀请失效后，原持有人仍可查看已有结果、取消任务和撤下发布。清除站点数据会失去原项目凭证。

| 运维命令参数 | 效果 |
| --- | --- |
| status | 查看开关、限额、已计金额、未确认金额与最近 20 份邀请。金额字段 Micro 以百万分之一元计 |
| limits 200 1000 3000 | 以分配置单任务 2 元、北京时间自然日 10 元、全库累计 30 元。累计额度不随重启重置 |
| switch images off | 暂停新的千问生图调用 |
| switch paid off | 暂停所有新付费请求，已发出的请求仍可能计费 |
| switch tasks off | 暂停创建项目和新任务，已有成果仍可查看 |
| revoke UUID | 使用邀请文件名中的 UUID 撤销整份邀请。已转发的链接也会失效 |

调用前在数据库内按保守单价预留，明确拒绝才退回该笔预留，状态未知保留全额，已确认的用量按费率结算。结算超出预留时会停用付费调用。此处控制平台发起的新请求，无法取代供应商侧的账户保护。正常使用时定期核对用量、费率、失败请求和剩余额度。

**应急下架。** 可先停止 Caddy 并收紧云防火墙，暂停付费和新任务，撤销受影响的邀请。怀疑密钥外泄时立即在供应商处禁用旧密钥，更新 Web 配置、重启 Web，再检查账单与日志。完整停服时还要停 Web、执行器并核查遗留容器。恢复期间保持外部访问关闭，核对备份时点以后的邀请撤销、已下架作品和消费。无法确认时，作废旧邀请并收紧剩余额度。恢复验证通过后再按顺序开放。
