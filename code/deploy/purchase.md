# Proof 上线前的购买与配置指南

**先提交域名实名资料，再买 1 个月的香港服务器。** 一台服务器、一个域名就够了。试用期间可以继续使用[本地工作台](http://127.0.0.1:4617/#home)，购买和审核不会影响本机项目。

**下单入口**　[① 信息模板](https://console.cloud.tencent.com/domain/template/list) → [② 注册域名](https://buy.cloud.tencent.com/domain) → [③ 导入 SSH 公钥](https://console.cloud.tencent.com/lighthouse/sshkey/index) → [④ 购买服务器](https://buy.cloud.tencent.com/lighthouse?from=lh-doc) → [⑤ 配置解析](https://console.cloud.tencent.com/cns)

## 先算清第一笔费用

以下为 2026-12-19 核对的腾讯云中国站价格。按普通可注册域名、服务器月付计算，不含模型调用、可选增值服务和另购的异地存储。下单前核对购物车中的年限、续费单价及优惠条件。[服务器价格](https://cloud.tencent.com/document/product/1207/73452) · [域名注册与续费价格](https://buy.cloud.tencent.com/domain/price)

| 方案 | 香港服务器 1 个月 | 域名 1 年 | 首次合计 | 域名续费 | 连续运行首年合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| **推荐 · .com** | ¥95 | ¥88 | **¥183** | ¥95/年 | ¥1,228 |
| 节省预算 · .cn | ¥95 | ¥33（页面优惠） | **¥128** | ¥38/年 | ¥1,173 |

两个方案二选一。如果只运行一个月，第一个月已经支付了整年的域名费。之后按需续服务器，每月预算 ¥95。若打算长期保留名字，单独设置域名到期提醒。

本方案用免费的 DNS 解析、Caddy 自动 HTTPS、同机 PostgreSQL 和本机磁盘。先跳过付费证书、云数据库、共享存储、CDN、负载均衡及付费控制面板。异地备份可先用自己已有的安全存储保存加密副本。[DNS 套餐对比](https://cloud.tencent.com/document/product/302/106264) · [Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)

## 1 · 先注册一个域名

1. 登录腾讯云中国站，完成账号实名。打开[域名信息模板](https://console.cloud.tencent.com/domain/template/list)，按实际持有人选择个人或企业，验证手机号和邮箱，提交真实资料。身份证件只在官方页面提交。
2. 等模板通过，进入[域名注册页](https://buy.cloud.tencent.com/domain)，搜索喜欢的名字。只买一个根域名，例如 `你的品牌.com`。选择普通注册、1 年、已通过审核的模板。碰到溢价、已有持有人出售或经纪服务，建议换个名字。
3. 付款后在域名控制台看命名与实名状态。如果收到官方邮箱验证提醒，按提示完成。模板审核与注册后的审核通常各需 1–3 个工作日。先等域名可以解析，再开始计算服务器租期。[快速注册与实名认证](https://cloud.tencent.com/document/product/242/39039)

按本指南直接使用中国香港源站，无需办理中国大陆 ICP 备案。域名实名认证仍要完成。将来改用中国大陆服务器或大陆 CDN 时，先重新核对备案要求。[腾讯云备案判断说明](https://cloud.tencent.com/document/product/243/19630)

## 2 · 在 Mac 上准备 SSH 登录

SSH 是后续管理服务器的登录方式。建议为 Proof 单独生成一对密钥，**仅上传文件名以 `.pub` 结尾的公钥**。如果已有这个项目的专用密钥，直接复用它的公钥。

打开 Mac「终端」，执行下面的命令。按提示为私钥设置口令并保存到密码管理器。若提示文件已存在，先停下核对，避免覆盖原来的密钥。[OpenSSH 密钥生成说明](https://man.openbsd.org/ssh-keygen)

```sh
mkdir -p "$HOME/.ssh"
ssh-keygen -t ed25519 -a 64 -f "$HOME/.ssh/proof_hk" -C proof-hk
```

生成成功后，以下命令复制公钥到剪贴板。

```sh
pbcopy < "$HOME/.ssh/proof_hk.pub"
```

进入[轻量应用服务器的 SSH 密钥页](https://console.cloud.tencent.com/lighthouse/sshkey/index)，选 **中国香港 → 创建密钥 → 使用已有公钥**，名称填 `proof-hk`，粘贴公钥。购买实例时选择同一地域的这把密钥。如果实例已经创建，可以在实例详情的「SSH 密钥」中在线绑定给 `ubuntu` 用户。[腾讯云密钥管理](https://cloud.tencent.com/document/product/1207/44573)

## 3 · 购买轻量应用服务器

打开[腾讯云轻量应用服务器购买页](https://buy.cloud.tencent.com/lighthouse?from=lh-doc)。按下表选择，最后核对订单只有 1 台服务器。若购买页里没有相同规格，先确认地域和 Linux 系统镜像，别直接升级到高价套餐。[购买步骤](https://cloud.tencent.com/document/product/1207/44548/) · [镜像记录](https://cloud.tencent.com/document/product/1207/47042)

| 购买项 | 选择 |
| --- | --- |
| 创建方式 | 操作系统镜像，Ubuntu Server 24.04 LTS，64 位 x86_64 |
| 地域与可用区 | 中国香港，随机分配可用区 |
| 套餐 | Linux 锐驰型，2 核 4 GB，60 GB SSD，200 Mbps 峰值，不限流量 |
| 登录方式 | SSH 密钥，选择 `proof-hk` |
| 名称、数量与时长 | `proof-demo-hk`，1 台，1 个月 |
| 续费与加购 | 试用期先关闭自动续费，跳过共享存储和额外套餐 |

锐驰型的 200 Mbps 是峰值，实际带宽可能较低。若该规格缺货，备选为香港 Linux 入门型 2 核 4 GB、70 GB SSD、30 Mbps、每月 2,048 GB，标价 ¥90/月，有流量包限制。[锐驰型说明](https://cloud.tencent.com/document/product/1207/115752) · [香港套餐表](https://cloud.tencent.com/document/product/1207/73452)

创建完成后，在实例详情记下 **公网 IPv4** 和到期日。公网 IPv4 用于域名解析和 SSH 登录。内网地址、Mac 的局域网地址以及 `127.0.0.1` 都不能填到公网 DNS 里。

## 4 · 先收紧防火墙，再登录

在实例详情打开「防火墙」。先新增只允许自己当前公网 IPv4 的 TCP 22 规则，来源写成单个地址加 `/32`。再移除已有的全网 22 和多余放行规则。保留现有管理会话，另开终端确认新连接成功后再退出。换网络导致连不上时，从腾讯云控制台更新来源 IP。[默认规则](https://cloud.tencent.com/document/product/1207/136745) · [管理防火墙](https://cloud.tencent.com/document/product/1207/44577)

| 入站规则 | 准备期间 | 正式开放时 |
| --- | --- | --- |
| TCP 22 | 仅管理员当前公网 IPv4/32 | 继续限制来源 |
| TCP 80、443 | 关闭 | Caddy 配置完成后对公网开放，供证书签发和网站访问 |
| TCP 4617、4618、5432、55438、Docker 接口及其余非必要端口 | 关闭 | 保持关闭 |

这里的 **22 端口来源填你上网时的公网 IP**。下节的 **DNS 记录值填服务器公网 IP**。云防火墙和主机防火墙都要检查，启用了 IPv6 也要核对相应规则。

将下面的 `SERVER_IP` 换成实例公网 IPv4，再在 Mac 终端执行。首次连接时，如果终端提示 ED25519 主机指纹，可在可信的云控制台终端运行 `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`，核对两边的 SHA256 指纹。无法核实时先停止连接。登录 Ubuntu 成功后，部署阶段再检查 SSH 的有效配置，确保禁止密码登录和 root 远程登录。[SSH 登录说明](https://cloud.tencent.com/document/product/1207/44578) · [查看公钥指纹](https://man.openbsd.org/ssh-keygen)

```sh
ssh -o IdentitiesOnly=yes -i "$HOME/.ssh/proof_hk" ubuntu@SERVER_IP
```

## 5 · 一次添加三条 DNS 记录

打开[云解析 DNS](https://console.cloud.tencent.com/cns)，进入「权威解析」，选中刚买的域名，打开「记录管理 → 添加记录」。使用免费版。假设买的是 `example.com`，只在「主机记录」栏填下表第一列，三条记录使用同一个公网 IPv4。[添加 A 记录](https://cloud.tencent.com/document/product/302/3449)

| 主机记录 | 类型 | 线路 | 记录值 | TTL | 用途 |
| --- | --- | --- | --- | --- | --- |
| `studio` | A | 默认 | 服务器公网 IPv4 | 600 秒 | `studio.example.com` 工作台 |
| `preview` | A | 默认 | 服务器公网 IPv4 | 600 秒 | `preview.example.com` 临时预览 |
| `apps` | A | 默认 | 服务器公网 IPv4 | 600 秒 | `apps.example.com` 已发布作品 |

记录值只填数字地址，不带协议、端口或路径。不需要购买三个域名，也不用添加 `@`、`www`、通配符或未配置的 IPv6 记录。已有网站或邮箱的域名要保留原记录。若使用其他 DNS 服务商，在当前生效的权威 DNS 处添加，避免直接切换整域解析。

在 Mac 上将第一行的示例域名改成自己的根域名。三行都返回同一个服务器公网 IPv4 即符合预期。DNS 生效只说明地址正确，网站还要等部署和证书签发完成才能打开。

```sh
domain=example.com
for host in studio preview apps
do
  printf '%s.%s  ' "$host" "$domain"
  dig +short A "$host.$domain"
done
```

## 6 · 准备模型和生产配置

**为线上环境新建专用密钥。** 曾经发到聊天里的凭证应尽快轮换。本地还在试用时，先用新的本地凭证替换并在空闲时重启验证，再撤销旧凭证。若怀疑正在被滥用，立即在供应商处停用。不要在聊天、项目需求、截图、Git 或命令行参数里提供密钥。

| 服务 | 需要准备什么 |
| --- | --- |
| [DeepSeek 控制台](https://platform.deepseek.com/api_keys) | 创建生产专用 API Key，保存为 `DEEPSEEK_API_KEY`。确认余额和模型权限。默认使用 `deepseek-flash`，验收规划缺少有效工具调用时用 `deepseek-v4-pro` 重试一次。[计价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) |
| [百炼北京控制台](https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key) | 在华北 2（北京）创建专用 `DASHSCOPE_API_KEY`，授权 `qwen-image-2.1-turbo`。确认服务器实际出口 IP 后可将它加入白名单并限制模型范围。[权限说明](https://help.aliyun.com/zh/model-studio/get-api-key) |
| Pixabay | 可选。当前可留空，图库搜索关闭，不影响千问生图 |
| 数据库与证书 | 部署时在实例内创建专用 PostgreSQL 账户、生成随机密码并配置 Caddy，无需另外下单 |

按北京地域每张 ¥0.10 估算，三张设计稿约 ¥0.30，换一组再加 ¥0.30，文字调用另计。[千问价格](https://help.aliyun.com/zh/model-studio/model-pricing)

线上邀请模式默认按单任务 ¥2、北京时间自然日 ¥10、全库累计 ¥30 控制新模型请求。这些是应用内限额，不是充值要求。服务商账单以实际扣款为准。本地开发模式没有这三项限制。建议同时打开供应商侧可用的余额提醒和限额。

## 7 · 买好后到这里就可以交接

- [ ] 域名实名审核已通过，三条 A 记录都指向实例公网 IPv4。
- [ ] 香港服务器运行中，已记下到期日，Mac 能以 `ubuntu` 登录，22 端口已限制来源。
- [ ] 生产专用的两个模型密钥已安全保存，准备在部署时直接写入服务器的受限配置。
- [ ] 已选好加密备份的异地保存位置，恢复私钥与备份分开保管。

交接时只需提供**根域名、服务器公网 IPv4、SSH 登录是否成功**。如果用了其他 SSH 密钥，可以提供本机文件路径。不要发送私钥内容、密钥口令、云账号密码、验证码或模型密钥。

后续按[单机部署指南](README.md)安装服务。三个域名写进 [hosts.env](hosts.env.example)，数据库和模型凭证单独写进仅 root 可读的 [web.env](web.env.example)。先通过[隔离执行复测](runner.md)和[加密恢复演练](recovery.md)，再开放网站端口、核对证书和访客权限，最后发出测试邀请。

**试用结束时**先关闭新任务和付费调用、撤销邀请、保存并验证备份。释放服务器前移除或改指三条 DNS 记录，避免域名继续指向回收的 IP。分别核对服务器和域名的续费设置，停用不再使用的模型凭证。销毁实例会影响数据，确认不再需要后再操作。[实例退还与销毁](https://cloud.tencent.com/document/product/1207/44608)
