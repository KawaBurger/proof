# Proof 的备份、恢复与回滚

一个恢复点包含 **同一停写窗口内的 PostgreSQL 专用库和完整构建目录**。库中有项目、消息、费用、版本和发布指针。构建目录保存 HTML、源码快照、图片、截图和录像。只恢复一边会造成项目缺件，或让旧版引用到错误的文件。

适用于已迁移到第 4 版及以上、使用 `public` schema 的 Proof。下列命令从仓库的 `code/` 目录或服务器上的部署包解压目录执行。生产示例中的挂载点、用户名和日期需按实际环境替换。

## 先跑一次隔离演练

准备 Python 3.10+、`age` 和 `age-keygen`、项目所需的 Node 和 `npm ci` 依赖、Docker Compose v2，以及本机已缓存的 `postgres:17-alpine` 镜像。

```sh
python3 scripts/recovery-drill.py
node --import tsx --test tests/recovery.test.ts
```

演练只使用随机命名的 Compose 项目。临时 PostgreSQL 17 禁用外网、无宿主端口、数据放在 tmpfs。脚本加载项目迁移，创建合成项目、已发布版本和五个样本文件，再用一次性 age 密钥完成加密和恢复。它比对文件内容、只读权限、当前版、发布版和编辑底稿，还要确认缺件、密文损坏、错误私钥和重复恢复同名库都被拒绝。完成后清理本次实例和密钥。脚本不拉镜像、不读取工作台 `.env`，不连接原有数据库，不调用模型。若进程被强制终止，按开头输出的随机项目名核对并清理该实例，切勿对生产项目执行 `down -v`。

该演练只验证存储链路，样本媒体用合成字节。上线前还需从实际异地副本在隔离机恢复并试播真实录像。记录版本、备份时间、恢复耗时、恢复出的项目和版本数量、缺件及复核人。

## 首次准备

- 在受控的离线恢复机生成 age X25519 密钥。私钥权限设为 `0600`，在两处受控介质保留可恢复副本。只把公钥文件分发给备份机。私钥不进入仓库、应用主机、备份卷、日志或命令行参数。
- 在备份机预先挂载外部 POSIX 存储，如 `/mnt/proof-backups`，限制访问并核对挂载来源和剩余容量。脚本用硬链接发布完整密文，已存在的文件不会被覆盖。对象存储可先在独立 POSIX 目录生成密文，再用受控同步任务上传、回读和核对校验值。
- 在备份机和恢复机各准备本地临时目录，权限 `0700`，使用加密卷或容量足够的内存盘。通过 `TMPDIR` 指定。临时目录会短暂存放明文数据库和 tar 包，建议预留至少两倍备份原始大小，恢复目录另计。正常退出会清理临时目录，断电或强制终止后需巡检残留。
- 只备份 Proof 专用数据库。加密包不会打包仓库、`.env`、全局角色或权限。用独立的密钥管理服务保管数据库凭据、供应商密钥、访问配置等。用户提交的内容、素材和发布标识均属敏感数据。浏览器持有的项目访问凭证无法从摘要还原。

在离线恢复机执行一次，私钥目录由保管人预先创建。

```sh
umask 077
age-keygen -o /secure/offline/proof.key
age-keygen -y /secure/offline/proof.key > /secure/offline/proof.pub
```

## 备份

1. 入口切换到维护页，阻止新请求。等待现有任务结束，停止所有工作台进程、队列消费者、定时任务和其他写入者，保留 PostgreSQL 运行。使用本目录 systemd 单元时，排空请求后先停止 `proof-web.service`，再停止 `proof-runner.service`。停止发布和迁移，确认没有人在写入构建目录。等待用户确认的任务可以保留。`--offline` 是操作员确认，脚本不会替你停服务。发现仍处于 `running` 的记录会拒绝备份。
2. 记录当前发布版本、数据库名、构建路径和配置版本。确认已选中正确的专用库和挂载点。首次启动且从未生成内容时，先确认库中没有文件引用，再创建空的构建目录。
3. 执行下列一种备份方式。输出文件必须在仓库和构建目录外。脚本只接收可识别的内容寻址文件，逐个校验 SHA-256。未知文件、符号链接、硬链接、摘要不符或数据库引用的文件缺失都会使操作失败。遇到异常文件先隔离并调查。
4. 把成功输出的密文 SHA-256 与发布版本、备份时间、密钥编号写入**独立可信记录**。从异地存储读回密文并核对摘要，再恢复流量。备份失败时保留前一个可用恢复点，排查后重试。避免在没有可用副本时继续破坏性迁移。

### Linux 生产机

使用与服务器匹配的 PostgreSQL 17 客户端 `pg_dump`、`psql`、`createdb`、`pg_restore`。备份角色只需连接和读取专用库全部数据。示例通过 Unix 套接字和权限为 `0600` 的挂载密码文件连接。跨主机时配置受信任的 `PGSSLROOTCERT` 和 `PGSSLMODE=verify-full`。不要把含密码的 URL 传给参数或开启 shell 跟踪。

```sh
export TMPDIR=/var/lib/proof-maint/tmp
export PGHOST=/var/run/postgresql PGPORT=5432 PGPASSFILE=/run/secrets/proof-backup.pgpass
recipient="$(cat /etc/proof/backup.pub)"
archive="/mnt/proof-backups/proof-$(date -u +%Y%m%dT%H%M%SZ).age"
mountpoint -q /mnt/proof-backups && \
python3 scripts/backup.py --offline --user proof_backup --database proof \
  --builds /var/lib/proof/builds --recipient "$recipient" --output "$archive"
```

`--builds` 应与工作台的 `PROOF_STORE_ROOT` 一致。省略时取已导出的 `PROOF_STORE_ROOT`，再回退到代码目录下的 `.proof/builds`。脚本不加载工作台环境文件，也不使用 `DATABASE_URL` 或 `PGPASSWORD`。

### 本机 Compose

保留已有 `db` 服务运行。使用容器内 PostgreSQL 17 客户端和本地套接字，默认库名、用户名均为 `proof`。可用 `--compose /path/to/compose.yaml` 指定含 `db` 服务的其他受信配置。

```sh
python3 scripts/backup.py --compose --offline \
  --recipient "$(cat /path/to/proof.pub)" \
  --output "/path/to/external/proof-$(date -u +%Y%m%dT%H%M%SZ).age"
```

## 恢复到隔离环境

只接收可信来源的备份。持有公钥的人也能生成新的密文。恢复时必须核对独立记录中的 SHA-256，不能临时从待恢复文件重新计算后当作可信值。数据库归档可能包含可执行 SQL，恢复机应与生产网络隔离。

在隔离机准备新的 PostgreSQL 17 实例和受限恢复角色。该角色需要连接 `postgres` 维护库、创建数据库并拥有新库的权限。不要给常驻应用角色授予创建数据库权限。恢复目标库和构建目录都必须**尚不存在**。目标库名须以 `proof_restore_` 开头。构建目录选在仓库和在用存储树之外，父目录应已存在且仅受信人员可写。

```sh
export TMPDIR=/var/lib/proof-maint/tmp
export PGHOST=/var/run/postgresql PGPORT=5432 PGPASSFILE=/run/secrets/proof-recovery.pgpass
digest="$(cat /secure/records/proof-20261219.sha256)"
python3 scripts/restore.py --user proof_recovery \
  --input /mnt/proof-backups/proof-20261219T000000Z.age \
  --sha256 "$digest" --identity /secure/offline/proof.key \
  --database proof_restore_20261219 --builds /var/lib/proof/builds-20261219
```

本机演练可把 `--user proof_recovery` 换为 `--compose`，使用默认用户在本机 Compose 中新建独立数据库。生产灾备请使用单独的恢复实例。脚本先验证密文、解密、检查白名单路径、清单、数据库和文件摘要，再从 `template0` 新建空库并在一个事务中导入。它核对数据库统计和全部文件引用后才复制产物，产物权限为 `0400`。脚本不会清空、覆盖、自动删除数据库或切换流量。

若流程中断，可能留下新建的空库、待检查的新库或不完整的新目录。保持隔离，不要上线。记录失败阶段，确认归属后由管理员处理残留。重试需使用另一组新名称。

## 验收、切换与回滚

1. 先用与备份匹配的发布版本启动隔离实例。核对数据库所有权、应用角色权限、目录所有者和只读权限。使用 `proof-web.service` 时，将新目录及其内容的所有权交给 `proof-web:proof-web`，在 `/var/lib/proof` 内使用独立目录，以满足 systemd 写权限范围。通过密钥管理系统为该实例同时设置新的 `DATABASE_URL` 与 `PROOF_STORE_ROOT`。不要把恢复角色的高权限凭证交给应用。验证期间关闭外部访问与付费调用。按执行器、工作台的顺序启动。
2. 核对健康检查、迁移版本、项目数量、当前版和旧版。用授权的测试项目核验消息、预览、源码续改所需的快照、图像、验收截图及录像，再检查已有发布链接和撤销状态。核对备份时间之后的撤销记录、额度及费用，防止旧链接重新生效或费用重复发生。
3. 正式切换前重新停写并记录最后一致点。确认可以接受从恢复点到故障时刻的数据缺口。保留旧发布包、旧库和旧目录，成对切换数据库和构建目录后再开放入口。
4. 若验收失败，保持停写，将发布版本、配置、数据库和构建目录一起切回上一个已验证组合。若新环境已经接收写入，先保全新增数据并制定对账、合并方案。不要直接回切丢弃新增记录，也不要对原库强行降级迁移。

按业务允许的数据损失窗口安排备份，至少在发布、重大迁移和密钥轮换前执行。保留多代异地副本，定期用其中一份完成隔离恢复。只有新密钥对应的备份已经恢复通过，并且旧备份全部过期后，才可退役旧私钥。
