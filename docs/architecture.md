# Proof 技术架构

[项目介绍](../README.md) · [产品文档](product.md) · [Roadmap](roadmap.md) · [本地开发](../code/README.md)

Proof 生成的是可独立运行的前端应用。**制作平台、生成的网页、操作网页的验收浏览器**有各自的权限和生命周期。平台持有项目数据与模型凭据，构建器把源码编译成静态 HTML，验收器只拿到要验证的那份 HTML。访客打开发布链接时，服务器无需再次启动 Agent 或容器。

本文描述仓库里的现有实现。数据库以 PostgreSQL 迁移 v5 为准。多租户、VM、云存储和应用后端的设计见 [Roadmap](roadmap.md)。

| 想了解什么 | 阅读入口 |
| --- | --- |
| 一条需求如何变成可验收的版本 | [运行拓扑与组件](#运行拓扑与组件) · [一次制作的时序](#一次制作的时序) · [接口与权限](#接口与权限) |
| 为什么助手能改网页却不能操作宿主机 | [Agent 与项目工作区](#agent-与项目工作区) · [执行服务与资源隔离](#执行服务与资源隔离) |
| 如何判断功能正常，失败时改什么 | [浏览器验收与修复](#浏览器验收与修复) |
| 源码、素材和录像如何保存 | [图片与文件存储](#图片与文件存储) · [版本与发布](#版本与发布) · [PostgreSQL 表结构](#postgresql-表结构) · [追溯一份验收单](#追溯一份验收单) |
| 如何限制付费请求并处理故障 | [用量控制与运行维护](#用量控制与运行维护) |

## 运行拓扑与组件

```mermaid
flowchart TB
    U["创作者"] --> C["Caddy · HTTPS"]
    G["作品访客"] --> C
    C -->|"工作台与 API"| W["proof-web · 4617"]
    C -->|"预览和发布分别按域名分流"| H["HTML 读取入口 · 4618"]
    subgraph Web["同一个 Node.js 进程"]
        W --> J["任务调度与 Pi 工具"]
        W --> DB[("PostgreSQL 17")]
        J --> DB
        H --> DB
        H --> F[("本机只读产物")]
        J --> F
        J --> I["图片适配器与转码子进程"]
        I --> F
    end
    J --> D["DeepSeek"]
    I --> Q["千问生图 / 可选 Pixabay"]
    J <-->|"Unix socket"| R["proof-runner · 独立系统账户"]
    subgraph Exec["rootless Docker"]
        R --> B["临时构建容器 · esbuild"]
        R --> V["临时验收容器 · Chromium / FFmpeg"]
    end
```

图中采用公网模式。浏览器分别向工作台、预览、成品三个来源请求内容。4617 和 4618 只绑定回环地址。两个端口共用 Web 进程和存储，**分源可以限制浏览器权限，不能隔离服务端进程故障**。数据库、文件、执行器和 Web 服务目前共用一台主机。

### 组件与调用关系

| 组件 | 入口与依赖 | 职责与约束 |
| --- | --- | --- |
| 工作台 | [React 19 入口](../code/web/main.tsx)、[工作区](../code/web/workbench.tsx)、[客户端](../code/web/client.ts) | Vite 构建静态工作台。管理项目凭证、草稿、活动任务与事件游标。预览应用在独立 iframe 中运行，不加载到工作台的 React 树。 |
| 交互组件 | [设计稿](../code/web/design.tsx)、[元素引用](../code/web/picker.tsx)、[验收回放](../code/web/review.tsx)、[版本](../code/web/editions.tsx) | 以批次 ID 回复选稿，以临时令牌引用元素，以构建 ID 关联验收记录，以版本 ID 恢复或发布。预览交互与验收操作互不共享页面状态。 |
| 入口与配置 | [main.ts](../code/server/main.ts)、[config.ts](../code/server/config.ts)、[http.ts](../code/server/http.ts) | Node.js 22、TypeScript、原生 HTTP、Zod。检查运行方式和执行权限，建立 pg 连接池，迁移数据库，装配生成、验收和图片适配器，启动两组监听。 |
| 任务编排 | [jobs.ts](../code/server/jobs.ts)、[数据库操作](../code/server/db/index.ts) | PostgreSQL 负责准入和状态，Web 进程中的 Promise、AbortController 与计时器负责实际执行。一条任务可以有多份候选构建和报告。当前没有独立的持久队列。 |
| Agent 与模型 | [Pi 生成器](../code/server/agent/generate.ts)、[DeepSeek 适配器](../code/server/agent/provider.ts)、[验收调度](../code/server/acceptance/review.ts) | Pi 负责受限工具调用。平台编排规划、实现、浏览器动作与独立判定，分别传递所需上下文。阶段之间通过结构化数据交接。 |
| 素材 | [图片服务](../code/server/images/service.ts)、[供应商](../code/server/images/providers.ts)、[转码](../code/server/images/codec.ts) | 平台调用千问生成参考图或配图，可选接入 Pixabay。下载和转码由平台控制，应用无需运行时读取供应商地址。 |
| 运行隔离 | [Runner 客户端](../code/server/runner/client.ts)、[服务端](../code/server/runner/service.ts)、[构建器](../code/server/executor/index.ts)、[验收器](../code/server/verifier/index.ts) | 公网通过受限协议请求构建或浏览器会话。执行服务拥有独立的 rootless Docker 权限，Web 账户不能直接操作 Docker。 |
| 持久化与发布 | [数据库迁移](../code/server/db/schema.ts)、[产物](../code/server/artifacts.ts)、[版本服务](../code/server/versions.ts) | PostgreSQL 保存业务关系、用量、事件和文件摘要。文件系统保存不可覆盖的内容。发布请求从已通过验收的版本解析 HTML。 |

**两套前端构建。** [工作台](../code/package.json)用 Vite 构建到 `dist/web/`。用户应用走[另一套固定依赖](../code/executor/package.json)和 esbuild 虚拟文件系统，入口由平台提供。修改预览中的商品价格不会重新编译工作台，也不会向平台安装依赖。

| 配置 | 用途 | 与公网的差异 |
| --- | --- | --- |
| `local` | 开发机、固定示例、模型联调 | 默认直连本机 Docker，跳过邀请与全站付费预算，验收浏览器不强制内层沙箱。只供本机使用。 |
| `invite` | 在回环地址演练邀请和预算 | 启用邀请及消费控制。默认仍是本机执行环境，不能当作公网安全配置。 |
| `public` | 三个 HTTPS 来源的受邀服务 | 强制独立执行服务与生产隔离检查。执行器不可用时保留已有内容的读取能力，构建和验收不会退回本机 Docker。 |

## 一次制作的时序

以「做一个满 50 元减 5 元的点单页」为例。大模型请求、文件写入、容器执行都在短数据库事务之外完成。中途刷新页面，任务仍由服务器推进。

```mermaid
sequenceDiagram
    participant U as 工作台
    participant W as Web 与任务服务
    participant P as PostgreSQL
    participant A as Pi 与模型
    participant F as 文件存储
    participant R as 执行服务
    U->>W: 提交需求、底稿 ID 和可选点选引用
    W->>P: 校验项目与额度，创建 run 和起始事件
    W-->>U: 202 与 run ID
    U->>W: 携带项目凭证，按序号订阅 SSE
    W->>A: 规划需求与验收条件
    opt 需要澄清或选稿
        W->>P: 保存问题、选项或设计批次，进入 waiting
        W-->>U: 显示交互卡片
        U->>W: 回复同一 run
        W->>P: 校验状态后恢复 running
    end
    W->>P: 冻结本次验收条件
    loop 首稿及必要的修复轮次
        W->>A: 提供底稿、条件及已确认的失败证据
        A-->>W: 受限编辑与构建请求
        W->>R: 发送源文件映射
        R-->>W: 返回编译结果或错误
        W->>F: 保存源码快照和最终 HTML
        W->>P: 关联候选构建并写入事件
        W-->>U: 允许试用候选稿
        W->>R: 启动独立浏览器，逐步操作
        R-->>W: 状态、截图与录像
        W->>A: 用原条件与采集证据判定
        W->>F: 校验并保存验收证据
        W->>P: 保存本轮报告
    end
    W->>P: 核对最新构建、证据和版本，提交结果
    W-->>U: 返回验收单和可用版本
```

**不要混淆任务完成、验收通过和对外发布。** 只回答问题也可以令 `runs.status = succeeded`。产出了一份明确失败的验收单，同样可能表示流程正常结束。是否验收通过看 `review_attempts.report.status`，是否形成正式版本看 `accepted_versions`，是否对外可访问看 `projects.published_version_id` 与发布标识。新版本不会自动替换已发布的页面。

### 任务状态与恢复

| 转换 | 触发与处理 |
| --- | --- |
| 新请求 → `running` | [startRun](../code/server/db/index.ts) 在事务内核对项目、底稿和授权，记录发起时的正式版本。部分唯一索引 `proof_one_active_run` 让所有项目共用一个活跃名额，冲突时拒绝，当前不排队。 |
| `running` → `waiting` → `running` | 持久化问题或设计批次，退出本轮执行，停止心跳和模型调用。回答或选稿后沿用同一任务 ID。等待仍占全局名额。受邀任务等待超过 20 分钟或邀请失效时可被回收，本地无邀请的等待任务没有这条超时。 |
| `running` → `succeeded / failed` | 正常完成答疑或验收流程，或因生成、构建等执行错误结束。任务执行段的超时为 12 分钟，等待后重新启动执行段。 |
| `running / waiting` → `cancelled` | 先提交取消状态，再通知进程内控制器中止。后到的回复不能继续提交版本。已发出的供应商调用可能仍会计费。 |
| `running / waiting` → `interrupted` | 启动时及每 15 秒扫描中断任务。执行每 5 秒更新心跳，超过 60 秒未更新的运行任务会被标为中断。等待任务按邀请状态与等待期限另行判断。不会自动重放未确认的付费请求。 |

### 事件与断线重连

[事件写入](../code/server/db/index.ts)在同一条 SQL 中递增项目的 `last_seq`，向 `events` 写入结构化事件，并向 `messages` 写入对应的用户或助手文本。序号在项目内单调增长，多个任务共用这一条时间线。用户不必从模型输出文字猜测任务状态。

[客户端](../code/web/client.ts)用 Fetch 读取 SSE，便于携带 `Authorization`。初次打开从项目快照获取状态，之后以 `after` 续读。服务端也接受 `Last-Event-ID`，每批最多 200 条，追平后约每 400 毫秒查一次新事件，约 12 秒发一次保活。等待、终态或已追平且无执行中任务时可以结束连接。重连补读已有事件，不会重新提交制作请求。

## 接口与权限

[路由实现](../code/server/http.ts)将体验资格、项目访问、临时预览和公开分享分开。`P` 在下表代表 `/api/projects/{projectId}`，`R` 代表 `P/runs/{runId}`。URL 中的项目 ID 只定位记录。

| 接口 | 主要输入与结果 | 访问条件 |
| --- | --- | --- |
| `GET /api/health` · `POST /api/invite` | 服务就绪状态和可见能力。用邀请换取会话 | 健康检查公开，兑换仅在启用邀请的模式可用 |
| `POST /api/projects` | 项目名，返回项目 ID 和只在创建时返回的项目凭证 | 公网需要有效邀请会话及可用创建额度 |
| `GET P` · `GET P/events?after=n` | 读取项目全貌、增量 JSON 或 SSE 事件 | 项目 Bearer 凭证 |
| `POST P/runs` | 普通需求、固定示例、重新验收或立即修复。返回任务和 202 | 项目凭证，公网还要匹配邀请、开关和限额 |
| `POST R/answer` · `POST R/design` | 回复澄清，或按批次选择、跳过、更换、重试设计稿 | 核对项目、会话、任务状态与当前批次 |
| `POST R/cancel` · `POST P/unpublish` | 停止任务或撤销发布 | 项目凭证，暂停新任务后仍可用 |
| `POST P/builds/{id}/preview` | 获取普通或点选预览的短期 URL | 项目凭证及该项目可见的构建，签发预览票据前校验文件 |
| `GET P/images/{digest}` · `GET P/evidence/{digest}` | WebP 素材或 PNG、WebM 验收媒体 | 项目凭证及该项目的素材或报告引用，知道摘要不足以读取 |
| `POST P/versions/{id}/restore` · `…/publish` | 恢复时须提交 `expectedHeadId`。发布指向指定正式版 | 项目凭证，公网还需匹配邀请。目标必须通过已验收版本视图 |

**邀请与项目凭证。** [前端](../code/web/invite.ts)取出链接片段后先清除片段，再提交兑换。[会话服务](../code/server/access.ts)校验有效期、撤销状态和设备名额。公网 Cookie 使用 `__Host-proof`、`Secure`、`HttpOnly`、`SameSite=Strict`，数据库会话最长 24 小时且不晚于邀请过期。邀请、会话和项目令牌分别使用随机值，数据库保存其摘要。项目令牌保存在工作台来源的 `localStorage`，输入草稿主要保存在 `sessionStorage`。同一邀请不等于同一项目所有者，清空浏览器存储后暂无账号找回机制。

**预览与分享的有效期。** 普通预览 `/p/{ticket}` 默认 5 分钟、至多缓存 512 个票据。点选预览 `/i/{ticket}` 默认 30 分钟、至多 128 个上下文。两者均在进程内，重启后重新申请。公开成品 `/app/{key}` 由数据库解析，持续到撤销。游客示例 `/showcase` 和示例录像 `/api/demo/video` 使用单独的 `proof_demo` 记录，不会暴露用户项目。

**点选的可信边界。** [服务端](../code/server/inspect.ts)从源码提取可选目标，暂存文件、行号和组件线索，只在点选预览中插入桥接脚本。[前端](../code/web/picker.tsx)检查消息来自当前 iframe、沙箱的不透明来源、当前通道和合法令牌。用户确认后提交票据、令牌以及修改一个还是全部的范围。服务端再次比对项目和底稿，用自己保存的定位信息组装上下文。页面显示的标签不能授权文件写入，旧引用失效时请求重新点选。

## Agent 与项目工作区

[任务调度器](../code/server/jobs.ts)持有任务状态和取消信号，决定何时等待用户、构建、验收或修复。Pi 负责当前阶段的决策。规划、写代码和浏览器操作使用不同的短期会话，每次只注册该阶段需要的工具。功能判定和视觉判定各发起独立的多模态请求。各阶段默认使用 DeepSeek Flash，因此即使隔离了上下文和调用权限，仍可能出现相同的模型误判。

[验收规划](../code/server/acceptance/agent.ts)用完整的 JSON 示例说明工具参数格式。如果 Flash 正常结束但没有有效的工具调用，例如参数末尾多出括号，平台会把原始需求和相同的上下文交给 DeepSeek V4 Pro 重试一次。新会话不携带出错的回复，工具权限和校验规则保持不变。两次请求按各自的模型价格从同一个任务预算中结算，只占一个任务名额。取消任务、额度不足或用量记录失败时不会触发重试。

### 上下文如何组成

[读取任务上下文](../code/server/db/index.ts)时，从本次选定的 `base_build_id` 沿父构建向前追溯最多四层，按时间顺序加入其中已成功任务的需求与补充回答。从 V2 续改时，后来基于 V3 提出的要求不会混进来。点选修改由[定位模块](../code/server/inspect.ts)把已核对的元素线索附在本轮需求中，不向模型开放用户浏览器的控制权。

[生成器](../code/server/agent/generate.ts)固定加载 [product-brief](../code/server/agent/skills/product-brief/SKILL.md) 和 [react-workspace](../code/server/agent/skills/react-workspace/SKILL.md)，分别约束产品行为与代码编辑方式。新建或涉及外观的制作任务还会加载 [frontend-design](../code/server/agent/skills/frontend-design/SKILL.md)。平台只从预设路径读这些文件，不会自动加载生成项目中的指令、插件或宿主机的 Pi 配置。技能指导模型如何工作，实际权限由服务端注册的工具和参数校验决定。

| 阶段 | 模型能看到什么 | 返回结果与权限 |
| --- | --- | --- |
| [需求规划](../code/server/acceptance/agent.ts) | 当前需求、历史需求、所选正式版的原检查，以及入口文件前 7,000 个字符 | `answer_question` 直接答复并结束，`ask_user` 最多追问一次，`propose_checks` 提交检查。存在原检查时可用 `reuse_checks` 沿用条件，仍需重新执行 |
| [设计与素材](../code/server/images/service.ts) | 设计要求、已有方案和允许使用的素材信息 | `propose_designs` 提议版式。按用户授权与服务配置开放 `generate_image`、`search_images` 和 `import_image`。导入只接受本次搜索的候选编号 |
| [生成与修改](../code/server/agent/generate.ts) | 需求、项目文件名、当前修订号、冻结的验收条件、可选设计图及修复反馈 | `ls`、`read`、`grep`、`edit_files`、获准的素材工具和 `build_preview`。不能执行 shell、安装依赖、直接访问数据库或发布 |
| [操作浏览器](../code/server/acceptance/navigation.ts) | 当前操作要求、可见页面、已做动作、剩余步数及上次定位失败原因 | `act_on_page` 每次只提出一个动作。操作会话不能写源码或给出通过结论 |
| [判定功能](../code/server/acceptance/functional.ts)与[检查视觉](../code/server/acceptance/visual-agent.ts) | 对应检查的证据，或不同屏幕尺寸的画面和参考图 | 只接受一次 `judge_interaction` 或 `report_visual_issues` 结构化输出。判定会话不能执行动作、修改检查或调用生成工具 |

### 写入、构建与中止

1. **读取副本。** [工作区](../code/server/agent/workspace.ts)把选定快照载入内存中的 `Map<路径, 文本>`。路径只作为键使用。`read` 支持按行读取，`grep` 执行字面搜索，最多返回 40 行。工具正文最多返回 16,000 个字符，并附上当前 `revision`。
2. **整批修改。** `edit_files` 必须携带最新修订号。服务端复制一份 Map，依次应用新增、整文件覆盖、唯一原文替换或删除，再[校验整个项目](../code/server/snapshots.ts)。单批新旧文本合计最多 2 MiB。项目只接受 `src/` 下的 TS、TSX 和 CSS，最多 64 个文件，源文本总量和序列化后的 JSON 均不得超过 1 MiB。入口 `src/App.tsx` 不可删除。任何一项失败都丢弃整批。修订号包含本轮编辑计数，撤销编辑也不会让旧请求重新生效。
3. **构建试用稿。** `build_preview` 校验修订号及相对初始快照的实际改动，再调用[固定构建器](../code/server/executor/index.ts)。只有源码或编译错误可以反馈给生成器继续改，未修改的失败稿不能原样重试。若模型提前结束，平台可代为构建已有改动，并最多提醒一次。构建成功后停止写入，本轮候选稿按源码与 HTML 摘要保存，用户此时即可试用。
4. **限制开销。** 单次生成或每轮修复最多 5 分钟、10 次生成模型请求、8 批成功编辑、3 次构建。每段连续执行另有 12 分钟总时限，包含验收和修复。等待用户时会退出本段执行，恢复后重建上下文。[模型适配器](../code/server/agent/provider.ts)关闭 SDK 自动重试，计费模式下每次请求单独预留和结算。用户取消或任务失去执行权时，取消信号会传给模型、构建器和验收会话。

## 浏览器验收与修复

### 写代码前固定验收条件

[验收条件模块](../code/server/acceptance/checks.ts)把每项检查规范为 `id / action / target / comparison / expected`。规划工具允许 1 至 6 项。比较方式包括数值 `amount`、文字或状态 `text` 和目标消失 `absent`。数值预期通过受限的四则运算解析器复算，适用时再套用明确的计数器上下限。选稿或追问结束后，平台将检查一次性写入 `runs.frozen_checks`。后续修复可读这些条件，不能改写它们。

例如燕麦拿铁 26 元、冰美式 24 元、满 50 减 5 元。逐杯添加后再移除冰美式，应付金额依次为 26、45、26 元。若最后仍显示 21 元，判定要能指出已移除美式且折扣没有取消。只看到页面上有「满 50 减 5」这行字无法证明结算正确。

### 从操作到可回放证据

[验收调度器](../code/server/acceptance/review.ts)读取候选稿对应的 HTML，按[会话协议](../code/server/verifier/index.ts)与 [Playwright 工作进程](../code/verifier/worker.mjs)串行通信。每轮使用新 Chromium 会话，各项检查在同一页面上依次操作，购物车等状态连续。用户自己的试用页面不参与录制。

| 协议操作 | 工作进程行为 |
| --- | --- |
| `start` | 接收不超过 2 MiB 的 HTML 字节。通过 Playwright 路由只响应首次指定的主文档导航，拦截其余请求。禁用下载和 Service Worker |
| `observe` | 在 Chromium 隔离的 JavaScript 上下文中读取最多 16,000 个字符的正文与 100 个控件。返回临时编号、角色、名称、禁用状态和可用值，不向模型提供 DOM 句柄 |
| `checkpoint` | 在一项检查开始前和全部动作结束后各采集一次 960 × 800 的遮罩截图与对应页面状态。每轮最多 12 次，不另计为用户动作 |
| `act` | 对观察到的目标执行 `click`、`fill`、`select`、限定按键的 `press`，或只做 `observe`。返回新页面状态、操作截图和录像时间点。模型不能提交 URL、任意选择器或脚本 |
| `visual` | 分别用新页面加载同一 HTML，采集 1440 × 900 桌面和 390 × 844 手机首屏。每轮仅允许一次 |
| `finish` | 结束录制，验证媒体并关闭会话。检查每项时间点落在视频内，保存后重新读取录像与截图，确认文件可用 |

操作模型通过 `more` 表示当前检查是否还需要后续动作。例如点开编辑、填写数值、提交共占三次决策。每项最多 12 次，整轮最多 40 次，定位失败也计数。目标失效或决策无效时，平台最多重新观察并调整两次，保留已经完成的动作。若仍无法继续，当前项标为「未验证」，后续依赖该状态的检查显示「未执行」。

录像来自 Chromium DevTools Protocol 的实际合成帧。工作进程仅在执行可见操作时按 12 fps 采样，等待模型期间暂停计时。FFmpeg 编码为 VP8 WebM，最多录制 85 秒，文件上限 16 MiB。交付前用 FFprobe 检查编码、尺寸和时长，再完整解码一次。单张 PNG 最多 4 MiB。[证据存储](../code/server/acceptance/evidence.ts)按内容摘要写入只读文件，验收单用 `atMs` 定位一项检查的首个动作。

### 功能判定

普通 AI 项目先完成操作和录制，再逐项判定。这样某项读数不清时，仍可继续采集后面可操作的步骤。每次[功能判定请求](../code/server/acceptance/functional.ts)仅附该项冻结条件、实际动作、前后两份页面状态，以及压缩后的两张遮罩截图。原始录像不发送给功能判定模型。

- **隐私筛选。** 已有文本框内容默认隐藏，测试填入的同值文本、数字、勾选和下拉状态等可能以结构化值发送。命中敏感信息规则、正文达到截断上限或序列化状态超过 40,000 字节时，不提交该组证据。遮罩和规则不能识别所有隐私内容，试用应使用虚构数据。
- **结论校验。** 模型提交 `checkId / status / actual / reason`，平台严格校验字段、检查编号和数值关系。例如预期为 26 元时，「实测 21 元且通过」会被视为证据矛盾。判定不清不会自动等同于产品失败。
- **示例与普通项目的差异。** 公开固定示例使用预设的三个动作和本地规则，不依赖付费模型。部分已知咖啡改价请求也可由本地规则生成检查，但普通生成项目仍按实际操作证据判定。自动修复演练把满减故障放在输入源码里，判定和修复走真实流程。

### 视觉验收

[视觉检查](../code/server/acceptance/visual.ts)在两种尺寸下检测空白、横向溢出、缺图和关键控件遮挡。基础检查将溢出和缺图先记为建议。已验收的底稿只改业务数字，且实际差异未触及 CSS、图片引用或布局代码时，可使用基础检查。首次生成、显式重新验收、从未通过的试用稿继续修改或不确定的变更，采用完整检查。

完整检查额外向[视觉模型](../code/server/acceptance/visual-agent.ts)提交两张首屏、可用的非敏感操作画面和可选参考图。参考图优先使用选定设计稿，否则只取本次底稿已完成完整视觉验收的桌面截图。模型最多返回六条问题，每条注明画面、类别、严重度和描述。阻断问题必须给出相对截图的千分比矩形区域，设计偏好只作建议。缺少必要画面、触发隐私保护或判定服务异常均为「未验证」。

### 重试、修复和版本决策

| 情况 | 处理方式 |
| --- | --- |
| 录像中断、截图不完整 | 在首次完成媒体验证前，允许用同一 HTML 重新录制一次。仅当检查编号、页面、已执行动作和剩余次数等完全一致时复用原操作决策。遇到预算或执行硬上限即停止 |
| 功能判定格式错误、短暂服务错误、单次超时 | 使用同一组证据独立重判一次，不重放动作、不修改代码。单次判定限时 45 秒，隐私问题、预算不足或证据矛盾不做这类重试 |
| 有明确的功能错误或阻断性视觉问题 | 报告为 `failed`，即使另有未确认项，也只将已确认的问题反馈给生成器。普通制作最多自动修复两轮，每轮从上一失败稿的快照修改，生成新构建，用新会话复验全部原条件 |
| 仅有未确认项 | 报告为 `unverified`，保存能取得的记录和试用稿，不凭猜测改代码。视觉建议 `warning` 本身不阻止通过 |
| 用户发起重测 | 「重新验收」复用源码、HTML 和检查条件并生成新记录，不改稿。「立即修复」也先复测原稿，确认故障后才进入修复流程。已通过的同一版本重测成功不会重复创建版本 |

纯视觉修复仅允许对已有文件做唯一原文替换。第一次若问题仅涉及遮挡、截断或溢出，且存在 CSS 文件，工具会进一步限制为只改 CSS。配图错误需有剩余重绘授权。固定示例、单独换图和只读重测不会进入通用自动修复。

[写入验收结果](../code/server/db/index.ts)时会再核对条件顺序、构建标识、摘要、时间点和报告。任务执行完毕、验收通过、版本已发布是三个不同的状态。只有满足本次检查与证据要求的构建才能进入正式版本，发布仍由用户决定。未写入检查的需求可能被遗漏，后续覆盖率改进见 [Roadmap](roadmap.md)。

## 图片与文件存储

### 四类文件如何关联到项目

本机默认目录为 `code/.proof/builds/`，公网示例使用 `/var/lib/proof/builds`，均由 `PROOF_STORE_ROOT` 配置。文件名来自内容的 SHA-256 摘要。下表中的 `h` 表示 64 位小写十六进制摘要。**文件名用于校验内容，项目权限来自数据库中的归属关系。**

| 逻辑对象 | 存储路径与单件上限 | 数据库引用及读取方式 |
| --- | --- | --- |
| [源码快照](../code/server/snapshots.ts) | `sources/{h}.json`，1 MiB | `snapshots.digest`。路径按键名排序，序列化为路径到文本的映射。读取时校验摘要，解析后重新编码并逐字节比较。 |
| [可运行页面](../code/server/artifacts.ts) | `{h}.html`，2 MiB | `builds.digest` 或 `proof_demo.digest`。对已内嵌图片的最终 HTML 计算摘要。验收、普通预览和发布都从这份内容读取。 |
| [设计稿与配图](../code/server/images/store.ts) | `images/{h}.webp`，300 KiB | `runs.metadata` 中当前或历史设计选项、附加素材引用摘要。可回看设计稿不等于已授权将它嵌进成品。 |
| [验收证据](../code/server/acceptance/evidence.ts) | `evidence/{h}`，PNG 4 MiB，WebM 16 MiB | `review_attempts.report` 内的录像、步骤截图、前后对照及视觉首屏，或 `proof_demo.video`。按签名识别格式，仅授权相应项目读取。 |

**写入一致性。** 各存储器在目标目录创建随机临时文件，写完后以硬链接发布到摘要路径，避免覆盖已有对象。重用内容前校验文件，读取时限制路径格式、文件类型、大小和摘要。源码、图片与验收媒体还会拒绝带写权限的对象。未完成的临时文件不会成为正常引用。

**事务边界。** 文件先落盘，随后写入候选构建、报告或素材引用。PostgreSQL 不能回滚已经写入的文件。若进程在两步之间退出，可能留下无人引用的文件。反过来，磁盘损坏可能让已有引用读不到对应字节。当前依靠读时校验、备份和恢复核对，尚无持续的引用巡检、自动回收和跨节点复制。

### 从选稿到成品图片

1. **设计方向。** 新项目可先让模型提出静态首屏方案，再由 [千问适配器](../code/server/images/providers.ts)调用 `qwen-image-2.1-turbo`。默认三张，明确要求两张时可生成两张，最多两批。每张图有独立状态。选定、跳过、自动选择、重试和重新生成都带批次标识，过期批次不能覆盖新选择。
2. **配图与搜索。** 选稿授权与成品配图授权分开。一次任务最多附加三张成品素材，单图替换的生成上限为一张。[图片工具](../code/server/images/service.ts)先在 `metadata.requests` 记录请求槽，再申请付费预留。已完成的同一请求重用摘要，结果未知时不盲目重发。模型只能按当次搜索返回的候选编号调用导入工具。
3. **图库边界。** Pixabay 每次搜索最多返回六个候选。适配器按检索词在进程内缓存候选 24 小时，最多 128 组。后端验证下载域名和路径，检查 DNS 返回的全部地址，并让实际 TLS 连接使用核准地址，拒绝重定向和错误的媒体类型。保存作者、来源页和许可引用。已实现适配器和[模拟测试](../code/tests/image-providers.test.ts)，真实图库账号的端到端验收仍待完成。
4. **转码。** [转码子进程](../code/server/images/codec-worker.ts)通过标准输入接收图片字节，不接收用户指定的文件路径或模型凭据。只处理单帧 PNG、JPEG、WebP，输入上限 8 MiB、1,000 万像素、长边 6,000 像素、宽高比不超过 10∶1。Sharp 处理方向、缩放并重新编码，长边最多 1,600 像素。[父进程](../code/server/images/codec.ts)限制 10 秒，子进程定期检查 RSS。它仍以 Web 账户运行，进程隔离的强度弱于独立虚拟机。
5. **内嵌与展示。** 源码只保存 `proof-image:{h}`。编译完成后，[materialize](../code/server/images/store.ts)再次确认该图属于本项目的成品素材，将引用替换成 WebP Data URL，再核算 HTML 大小和摘要。工作台回看使用有凭证的接口，[前端缓存](../code/web/ui.tsx)按项目、凭证和图片摘要合并请求，在内存中最多保留 12 张、60 秒。

同一张 WebP 可以被多份源码快照引用。但 HTML 为了独立运行会内嵌图片，因此不同版本的 HTML 仍可能重复占用空间。迁移到对象存储时，需要分别统计源素材、编译成品和录像的实际占用。

## 版本与发布

[版本服务](../code/server/versions.ts)维护三个独立指针。`working_build_id` 是默认编辑底稿，可能是尚未通过验收的稿件。`current_version_id` 是当前正式版。`published_version_id` 是访客能打开的版本。**查看、续改、恢复、发布分别有不同的写入语义。**

假设当前正式版为 V4，已经发布的是 V3，用户打开历史 V2。下表各行从同一起点出发。

| 操作 | 发生的写入 | 对外页面 |
| --- | --- | --- |
| 查看 V2 | 只切换工作台正在显示的构建与报告 | V3 |
| 基于 V2 改价后通过 | 载入 V2 的源码副本，创建新快照和构建。以 V2 为来源新增 V5，提交前验证当前正式版仍为 V4 | V3 |
| 基于 V2 修改后未通过 | 保留候选构建和失败证据。仅当原底稿仍是当前工作稿时才移动工作稿指针，不以失败的历史分支覆盖其他工作稿 | V3 |
| 恢复 V2 | 在无活动任务且版本未变化时新增 V5，直接复用 V2 的构建、快照和原验收记录，不调用模型 | V3 |
| 发布 V2 | 保持当前正式版为 V4，只切换发布指针。原发布地址保持不变 | V2 |
| 撤销发布 | 清空发布指针和公开标识。再次发布时生成新地址 | 原地址失效，已下载或仍在浏览器中的副本无法收回 |

**衡量是否可以交付。** [completeReview](../code/server/db/index.ts)先锁定任务并核对最后一份候选构建和报告。创建新版本前再比较 `current_version_id` 与 `expected_head_id`。只有内容一致、证据充分、状态未过期，才在同一事务中分配项目内版本号、更新指针和写入完成事件。历史版本不做就地修改。数据库查询正式版统一通过下文的 `accepted_versions` 视图。

**复验与版本号。** 对已经通过的原稿复验，平台为新任务创建独立构建记录，沿用原 HTML 和快照摘要，原报告不变。内容完全相同的正式版复验成功不重复发版。未通过的试用稿若在复验中首次通过，则可以获得正式版本。

## 执行服务与资源隔离

### 进程权限

| 边界 | 允许的操作 | 拒绝的操作与失败行为 |
| --- | --- | --- |
| [Caddy](../code/deploy/Caddyfile) → Web | 覆写站点和来源 IP 标头，按三种主机名转发。请求体最多 48 KiB | 预览和发布入口仅接受指定路径，不转发 Cookie 与 Authorization。Web 再次核对主机、来源与 JSON 结构。 |
| [proof-web](../code/deploy/proof-web.service) → 外部服务 | 访问数据库、持久文件、获准的供应商和业务套接字。systemd 配置 `MemoryMax=1250M`、`TasksMax=160` | [生产预检](../code/server/runner/client.ts)拒绝 root、Docker 环境变量、已知 Docker 套接字的写权限和不合规的执行服务目录。平台仍持有高价值凭据，需要保护整个进程。 |
| [proof-runner](../code/deploy/proof-runner.service) → 容器 | 使用本账户的 rootless Docker。只允许 Unix 套接字，服务自身 `MemoryMax=400M`、`TasksMax=64` | 不读 Web 环境文件和项目存储。[入口自检](../code/server/runner/main.ts)拒绝携带数据库或模型凭据的环境，并检查 cgroup、seccomp、镜像和浏览器沙箱。服务自身的限制与容器各自的限制分开计。 |

### 从 Web 到容器

[传输层](../code/server/runner/transport.ts)使用换行分隔的 JSON。套接字目录由执行账户与通信组持有，生产套接字权限为 `0660`。每条连接只承载一次就绪探测、一次构建或一次验收会话。接收端在解析前限制字节数，拒绝多条请求挤在同一帧。首包上限为 4 MiB 加 4 KiB，后续每个命令最多 4 KiB。

[执行服务](../code/server/runner/service.ts)最多接受 8 条连接，但同时只运行 **1 个**构建或验收作业。协议仅接受 `ready / build / start` 和浏览器会话命令。会话最多处理 100 条后续命令，含观察、截图和结束指令。动作数另有更小的上限。调用方不能指定镜像、挂载点、环境变量、目标 URL 或沙箱选项。

| 已配置限额 | [构建容器](../code/server/executor/index.ts) | [验收容器](../code/server/verifier/index.ts) |
| --- | --- | --- |
| 镜像与入口 | `proof-react-builder:1`，[build.mjs](../code/executor/build.mjs) | `proof-verifier:1`，[worker.mjs](../code/verifier/worker.mjs) |
| CPU、内存、PID | 1 核配额，256 MiB，64 个 PID | 1.5 核配额，896 MiB，160 个 PID |
| 文件描述符、临时盘 | 256，`/tmp` 16 MiB，无 IPC | 1,024，`/tmp` 160 MiB，私有共享内存 96 MiB |
| 时间 | 默认构建执行时限 15 秒，最多 60 秒 | 会话最长 5 分钟，观察、操作、视觉检查和视频收尾另有命令超时 |
| 主要输入与输出 | 仅接收源码映射，输出单份 HTML 或编译错误 | 仅接收要测的 HTML 和受限动作，输出状态、截图和视频 |

两个容器均固定 UID/GID 为 1000，使用只读根文件系统、无外网、禁止提权、清除 capabilities、禁用运行时拉取镜像、不挂载项目目录。构建时只允许项目内相对引用及 `react`、`react/jsx-runtime`、`react-dom/client`，不会执行用户提供的 npm 脚本。公网验收在 Docker seccomp 之外再检查 Chromium 渲染进程的命名空间与过滤器。资源限制的生效依赖主机环境，Runner 启动时核对 cgroup v2、systemd 驱动和相关能力。[Docker rootless 资源限制说明](https://docs.docker.com/engine/security/rootless/tips/)

### 应用运行在谁的浏览器里

服务端验收浏览器在断网容器内。网页交付后，**用户浏览器也会执行生成的 JavaScript**。两条执行路径面对的威胁不同。

- **工作台预览。** 受限 iframe 只允许脚本运行。响应 CSP 禁止连接、表单提交和外部资源，图片限 Data URL 或 Blob，字体限 Data URL。只允许工作台嵌入预览。未授予 `allow-same-origin`，点选消息还要校验窗口和通道。[CSP sandbox 的来源语义](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/sandbox)
- **公开成品。** 相同的页面限制通过 HTTP 响应头下发，禁止其他页面嵌入。发布服务只根据公开标识返回成品，工作台对话、项目凭证、源码快照和验收记录不随成品发出。HTML 中的业务逻辑与内嵌素材则对访问者可见。
- **剩余风险。** 策略无法保证脚本低耗能、页面没有诱导行为或浏览器永不发生导航。服务端容器与宿主仍共享内核。当前没有每个应用独享的 VM，也没有在访客设备上强制执行 CPU 配额的能力。后续措施见 [Roadmap 的威胁模型](roadmap.md#威胁模型与资源保护)。

## 用量控制与运行维护

### 不同层的开销如何限制

| 层级 | 当前行为 | 需要注意的边界 |
| --- | --- | --- |
| 请求入口 | [按 IP 分类限流](../code/server/access.ts)，每分钟兑换 12、写入 60、读取 300、预览或成品请求 240。进程内最多保留 8,192 个计数桶 | 受邀和公网模式启用。进程重启后清空，横向扩容时无法自动跨副本合并。 |
| 邀请 | 每份邀请每 24 小时最多新建 20 个项目，任务每小时最多 5 次、每 24 小时最多 15 次，另有邀请总次数与设备名额 | 统计依赖数据库。不同设备共用同一邀请的额度，等待中的会话仍需受控。 |
| 任务与供应商 | [预算服务](../code/server/budget.ts)用 AsyncLocalStorage 关联任务。初始化时单任务、当日、累计预算分别为 2、10、30 元，可由运维修改 | 按发起预留的上海自然日计入日预算。供应商结果未知仍占用预留，在途调用可能产生实际费用。金额是应用侧估算，不代表最终账单。 |
| 物理资源 | 进程、容器、输入输出均有各自限额。执行服务超时、断连或取消会尝试关闭会话并清理容器 | 单任务限额不限制历史数据累积，也不保证整机永远有空闲内存和带宽。主机掉电或 Docker 无响应后应核对遗留作业。 |

### 失败后的可用性

| 情况 | 预期行为与核对入口 |
| --- | --- |
| 执行器离线 | Web 可以继续读取已保存的项目和成品。公网健康检查会显示未就绪，不降级到直接执行。依赖探测结果最多缓存 5 秒，恢复后用[目标机自检](../code/deploy/runner.md)跑完整点单与解码。 |
| 供应商异常或费用超出预估 | [运维命令](../code/server/ops.ts)可分别暂停新任务、生图和付费调用。已经保存的结果仍可回看，有项目凭证的用户仍可取消或撤销发布。不能把关闭开关等同于撤回在途请求。 |
| 需要更新服务 | [发布脚本](../code/scripts/bundle.mjs)按清单检查文件、敏感内容和媒体格式，打包并计算摘要。[部署流程](../code/deploy/README.md)将版本安装到独立目录。回滚时同时核对应用、两个镜像和策略文件，不能用源码回退替代数据恢复。 |
| 需要恢复数据 | [离线备份](../code/scripts/backup.py)要求先停止写入，将 PostgreSQL 归档与校验过的文件打包加密。[恢复工具](../code/scripts/restore.py)向新数据库和新目录恢复，核对数量、摘要、引用再做人工切换。凭据应另行管理。目标环境的真实异地恢复仍需[单独演练](../code/deploy/recovery.md)。 |

### 复核实现

在 `code/` 执行 [开发指南](../code/README.md)中的测试。建议从这几组回归用例开始阅读。

- [任务和并发](../code/tests/db.test.ts) · [版本及复验](../code/tests/versions.test.ts) · [预算](../code/tests/budget.test.ts)
- [项目文件权限](../code/tests/workspace.test.ts) · [执行器协议](../code/tests/runner.test.ts) · [三个 HTTPS 入口](../code/tests/edge.test.ts)
- [功能判定](../code/tests/functional.test.ts) · [真实浏览器](../code/tests/verifier.test.ts) · [备份与恢复](../code/tests/recovery.test.ts)

这些测试分别检查代码约束、数据库事务、容器和浏览器行为。它们不能替代供应商真实账号联调、生产主机容量测试和灾难恢复演练。

## PostgreSQL 表结构

Proof 使用 PostgreSQL 17。以下是服务端迁移到 v5 后的实际结构，包含 **14 张表、98 个字段、1 个普通视图、37 个索引**。数据库记录归属、状态与摘要。HTML、源码、图片和验收媒体保存在数据库之外。生成应用中的商品、订单等业务对象没有写入这套库的接口。

[项目与任务](#项目与任务) · [事件与对话](#事件与对话) · [源码构建与验收](#源码构建与验收) · [邀请与示例](#邀请与示例) · [预算与费用](#预算与费用) · [迁移与索引](#迁移与索引)

```mermaid
erDiagram
    proof_invites o|--o{ projects : "发起创建"
    proof_invites ||--o{ proof_sessions : "兑换"
    projects ||--o{ runs : "执行"
    runs ||--o{ proof_charges : "预留费用"
    runs ||--o{ events : "记录"
    events ||--o| messages : "显示"
    projects ||--o{ snapshots : "保存"
    runs ||--o{ builds : "产出"
    snapshots o|--o{ builds : "提供源码"
    builds ||--o| review_attempts : "对应报告"
    builds ||--o{ versions : "被版本引用"
    versions o|--o{ versions : "基于旧版续改或恢复"
```

图中只画主要关系。14 张表合计有 14 个主键、13 个唯一约束、22 个外键和 38 个 CHECK 约束。下表中同项目引用 `X → 表` 表示复合外键 `(project_id, X) → 表(project_id, id)`。在 `projects` 自身，左边的项目键为 `id`。这些约束防止把另一个项目的稿件或版本挂到当前项目。所有外键均使用 PostgreSQL 默认的 `NO ACTION`，没有级联删除。默认值栏的「—」表示未显式设置默认值。

### 项目与任务

#### `projects` · 项目、编辑底稿与公开入口

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 项目主键。 |
| `name` | `text` | 否 | — | 项目名称，1–100 个字符。 |
| `token_hash` | `bytea` | 否 | — | 项目访问凭证的 SHA-256 摘要，长度固定 32 字节。 |
| `created_at` | `timestamptz` | 否 | `clock_timestamp()` | 创建时间。 |
| `last_seq` | `integer` | 否 | `0` | 已分配的项目事件序号，非负。 |
| `current_version_id` | `uuid` | 是 | — | 同项目引用 `current_version_id → versions`，指向当前正式版。 |
| `published_version_id` | `uuid` | 是 | — | 同项目引用 `published_version_id → versions`，指向对外发布的版本。 |
| `working_build_id` | `uuid` | 是 | — | 同项目引用 `working_build_id → builds`，下次编辑默认从此处读取源码。 |
| `publication_key` | `text` | 是 | — | 唯一公开标识，32 个字母、数字、下划线或连字符。与发布版本同时为空或同时有值。 |
| `invite_id` | `uuid` | 是 | — | 外键指向 `proof_invites.id`，记录创建邀请，本地项目可为空。 |

[发布服务](../code/server/versions.ts)锁定项目行后更新发布指针。首次发布生成标识，切换版本沿用同一地址，撤销时清空发布指针和标识。编辑和恢复都不改动发布指针。公开地址只能解析到已通过验收的 HTML 摘要。

#### `runs` · 一次制作、追改或复验

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 任务主键。 |
| `project_id` | `uuid` | 否 | — | 外键指向 `projects.id`。组合 `(project_id, id)` 唯一，供同项目外键引用。 |
| `status` | `text` | 否 | — | 必须为 `running`、`waiting`、`succeeded`、`failed`、`cancelled` 或 `interrupted`。 |
| `error` | `text` | 是 | — | 面向用户的错误信息。 |
| `created_at` | `timestamptz` | 否 | `clock_timestamp()` | 创建时间。 |
| `heartbeat_at` | `timestamptz` | 否 | `clock_timestamp()` | 最近一次心跳或状态推进时间。 |
| `finished_at` | `timestamptz` | 是 | — | 仅 `running`、`waiting` 时为空，其余状态必须填写。 |
| `base_build_id` | `uuid` | 是 | — | 同项目引用 `base_build_id → builds`，本次实际读取的底稿。 |
| `model_calls` | `integer` | 否 | `0` | 已记录的模型调用次数，非负。 |
| `input_tokens` | `bigint` | 否 | `0` | 输入用量，非负。 |
| `output_tokens` | `bigint` | 否 | `0` | 输出用量，非负。 |
| `cache_read_tokens` | `bigint` | 否 | `0` | 缓存读取用量，非负。 |
| `cache_write_tokens` | `bigint` | 否 | `0` | 缓存写入用量，非负。 |
| `cost_usd` | `numeric(20,12)` | 否 | `0` | 按模型用量估算的美元费用，非负。人民币预算以费用流水为准。 |
| `question` | `jsonb` | 是 | — | 仅 `waiting` 时必须有值，其他状态必须为空。字段包括 `text` 与 `choices[]`。 |
| `clarification` | `text` | 是 | — | 用户对需求追问的补充回答。 |
| `frozen_checks` | `jsonb` | 是 | — | 非空时必须是非空 JSON 数组。保存修复和复验沿用的检查条件。 |
| `metadata` | `jsonb` | 否 | `'{}'` | 必须为 JSON 对象。存储点选、设计、图片和复验上下文。 |
| `base_version_id` | `uuid` | 是 | — | 同项目引用 `base_version_id → versions`，记录本次修改所基于的正式版本。 |
| `expected_head_id` | `uuid` | 是 | — | 同项目引用 `expected_head_id → versions`，记录启动时的当前版本，供提交时校验。 |
| `invite_id` | `uuid` | 是 | — | 外键指向 `proof_invites.id`，用于按邀请计算任务数与用量限制。 |

**如何读一次任务。** 从历史 V2 续改，项目当前是 V4，此时 `base_version_id` 指向 V2，`base_build_id` 指向 V2 的构建，`expected_head_id` 指向 V4。若提交时当前版本已经变化，写入正式版本的事务会回滚。若上一次验收未通过，下一次任务还可以基于试用稿继续，底稿和正式版可以不同。

**并发准入。** [startRun](../code/server/db/index.ts) 先尝试插入 `running` 行，取得全局名额后再锁项目并读取底稿。部分唯一索引 `proof_one_active_run` 对所有 `running` 和 `waiting` 行索引同一个常量。竞争者收到 HTTP 409。详见[任务状态与恢复](#任务状态与恢复)。

**结构化上下文。** [检查条件](../code/server/acceptance/types.ts)每项包含 `id`、`action`、`target`、`expected` 和 `comparison`。规划工具最多提交 6 项，底层冻结函数兼容 1–32 项，两处都要求编号唯一，比较方式为 `amount`、`text` 或 `absent`。后续修复不能改写已冻结的条件。[任务元数据](../code/server/images/store.ts)按需写入以下内容。

| 数据 | 主要字段与用途 |
| --- | --- |
| 点选 | `selection` 记录元素名称、单个或全部、是否换图。受信定位提示 `location` 记录文件、行号、组件或素材标识。 |
| 选稿与配图 | `design` 保存批次、轮次、候选项、选中项和反馈，`previous` 保留历史批次。`images[]` 保存来源及摘要，`requests` 按请求记录用途、状态、重试、模型和费用。 |
| 重新验收与修复 | `action` 为 `recheck` 或 `repair`。服务端从原构建关联的任务重取 `checks`、`reviewDigest`、`reviewPrompt`、`reviewDesign`，不复制旧授权或待处理的生图请求。 |

### 事件与对话

#### `events` · 项目内的有序事件流

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `project_id` | `uuid` | 否 | — | 与 `seq` 组成主键。 |
| `seq` | `integer` | 否 | — | 项目内的正整数序号，跨任务连续分配。 |
| `run_id` | `uuid` | 否 | — | 同项目引用 `run_id → runs`。 |
| `type` | `text` | 否 | — | 事件名称，例如 `run.started`、`run.candidate`、`run.attempt`。 |
| `data` | `jsonb` | 否 | — | 用户事件写入 `prompt`，其余事件写入 `summary`，并可附 `buildId`、`digest`、`question`。 |
| `created_at` | `timestamptz` | 否 | `clock_timestamp()` | 事件时间，也是对应消息的展示时间。 |

#### `messages` · 工作台对话

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 消息主键。 |
| `project_id` | `uuid` | 否 | — | 所属项目。 |
| `seq` | `integer` | 否 | — | `(project_id, seq)` 唯一，并作为复合外键指向 `events(project_id, seq)`。 |
| `role` | `text` | 否 | — | 限 `user` 或 `assistant`。 |
| `content` | `text` | 否 | — | 对话文本。通过关联事件获取任务 ID、时间和历史追问选项。 |

[record](../code/server/db/index.ts) 在同一条 SQL 中递增 `projects.last_seq`、插入事件和对应消息，外层事务回滚时三者一起撤销。刷新页面时，`readProject` 以 `REPEATABLE READ READ ONLY` 获取含游标的一致快照。此后按 `seq > lastSeq` 升序补读，每批最多 200 条，防止快照与订阅之间漏掉消息。

### 源码构建与验收

#### `snapshots` · 不可变源码引用

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 快照主键。 |
| `project_id` | `uuid` | 否 | — | 外键指向 `projects.id`。`(project_id, id)` 唯一。 |
| `digest` | `text` | 否 | — | 源码快照 SHA-256，64 位小写十六进制。`(project_id, digest)` 唯一，同项目相同内容复用快照。 |
| `created_at` | `timestamptz` | 否 | `clock_timestamp()` | 该项目首次登记此摘要的时间。 |

#### `builds` · 可运行的候选稿

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 构建主键。 |
| `project_id` | `uuid` | 否 | — | 所属项目。`(project_id, id)` 唯一。 |
| `run_id` | `uuid` | 否 | — | 同项目引用 `run_id → runs`。一轮修复可产生新的构建。 |
| `digest` | `text` | 否 | — | HTML 的 SHA-256，64 位小写十六进制。`(project_id, run_id, id, digest)` 唯一。 |
| `created_at` | `timestamptz` | 否 | `clock_timestamp()` | 构建登记时间。 |
| `snapshot_id` | `uuid` | 是 | — | 同项目引用 `snapshot_id → snapshots`。历史构建可以没有源码，正式版本必须有源码。 |

#### `review_attempts` · 一次构建的验收报告

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `sequence` | `bigint` | 否 | `GENERATED ALWAYS AS IDENTITY` | 数据库生成的排序号。按任务回看多次验收时使用，允许序号有间隔。 |
| `project_id` | `uuid` | 否 | — | 所属项目。 |
| `run_id` | `uuid` | 否 | — | 所属任务。组合 `(project_id, run_id, build_id)` 唯一。 |
| `build_id` | `uuid` | 否 | — | 主键，每个构建最多存一份最终报告。 |
| `digest` | `text` | 否 | — | 被测 HTML 摘要。四列外键 `(project_id, run_id, build_id, digest)` 指向 `builds(project_id, run_id, id, digest)`。 |
| `report` | `jsonb` | 否 | — | 报告。数据库检查 `buildId`、`digest` 与本行一致，并检查状态值。完整性由服务端另行校验。 |
| `created_at` | `timestamptz` | 否 | `clock_timestamp()` | 验收落库时间。 |

[报告结构](../code/server/acceptance/types.ts)包含 `status`、`steps[]`、`video`、`durationMs`、`note` 和可选的 `visual`。步骤记录检查编号、动作、预期、实测值、状态、录像时间点和截图摘要。`judgment` 可附判定理由和前后截图摘要，`visual` 可附检查模式、各端首屏和带位置的视觉问题。录像与截图字段只引用媒体摘要。

[recordAttempt](../code/server/db/index.ts) 锁定任务，核对最新构建与冻结条件，校验步骤顺序、时间点、媒体摘要和金额比较。结论限定为 `passed`、`failed`、`unverified`。未满足证据要求时降为 `unverified`，不能触发代码修复。录制重试发生在保存报告之前。独立复验另建构建记录，沿用原稿摘要和快照，保留原有报告。

#### `versions` · 正式版与恢复记录

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 版本主键。 |
| `project_id` | `uuid` | 否 | — | 外键指向 `projects.id`。`(project_id, id)` 唯一。 |
| `number` | `integer` | 否 | — | 项目内正整数版本号，`(project_id, number)` 唯一。 |
| `source_version_id` | `uuid` | 是 | — | 同项目自引用 `source_version_id → versions`，标明续改或恢复的来源。 |
| `snapshot_id` | `uuid` | 否 | — | 同项目引用 `snapshot_id → snapshots`。 |
| `build_id` | `uuid` | 否 | — | 同项目引用 `build_id → builds`。 |
| `created_at` | `timestamptz` | 否 | `clock_timestamp()` | 正式版创建时间。 |
| `acceptance_run_id` | `uuid` | 是 | — | 非空值唯一。`(project_id, acceptance_run_id, build_id)` 外键指向 `review_attempts(project_id, run_id, build_id)`。 |
| `restored` | `boolean` | 否 | `false` | 为真时必须指定来源版本，且 `acceptance_run_id` 必须为空。 |

#### `accepted_versions` · 对外可用的版本视图

视图返回 `versions` 全部列和 `builds.digest`。它要求构建、项目和快照相符，构建所属任务已成功结束，存在由该任务验收通过的原版本，且关联报告为 `passed`。恢复记录还需证明来源版本引用同一项目、构建与快照。历史列表、从旧版续改、恢复和发布均通过该视图筛选。

### 追溯一份验收单

假设用户在 V4 时恢复了 V2，后来问「为什么 V5 的验收录像和 V2 一样？」可以从版本追溯到实际受测的构建。下面的只读查询用 `$1` 绑定已获授权的项目 UUID，用 `$2` 绑定项目内的版本号。它只查关联关系与判定结果，不返回凭证、原始对话或录像内容。

```sql
SELECT v.number, v.restored, src.number AS source_number,
       b.id AS build_id, b.digest AS html_digest, s.digest AS source_digest,
       a.run_id AS reviewed_by_run, a.report ->> 'status' AS verdict,
       a.created_at AS reviewed_at
FROM accepted_versions AS v
JOIN builds AS b
  ON (b.project_id, b.id) = (v.project_id, v.build_id)
JOIN snapshots AS s
  ON (s.project_id, s.id) = (v.project_id, v.snapshot_id)
JOIN review_attempts AS a
  ON (a.project_id, a.run_id, a.build_id, a.digest)
   = (b.project_id, b.run_id, b.id, b.digest)
LEFT JOIN versions AS src
  ON (src.project_id, src.id) = (v.project_id, v.source_version_id)
WHERE v.project_id = $1 AND v.number = $2;
```

如果 V5 是直接恢复的版本，`restored` 为真，`source_number` 为 2。对比 V2 和 V5，两行的构建 ID、两份内容摘要和验收任务 ID 应相同。这里通过 `builds.run_id` 查原报告，因为恢复版本的 `acceptance_run_id` 为空。若要看修复前的失败记录，改按同一验收任务下的 `review_attempts.sequence` 排序，不能只看正式版本视图。

### 邀请与示例

#### `proof_invites` · 授权范围与额度

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 邀请主键。 |
| `token_hash` | `bytea` | 否 | — | 唯一的邀请凭证摘要，固定 32 字节。 |
| `created_at` | `timestamptz` | 否 | `clock_timestamp()` | 创建时间。 |
| `expires_at` | `timestamptz` | 否 | — | 邀请到期时间。 |
| `revoked_at` | `timestamptz` | 是 | — | 主动撤销时间。 |
| `devices` | `integer` | 否 | — | 允许同时有效的浏览器会话数，1–50。 |
| `max_tasks` | `integer` | 否 | — | 整份邀请累计允许的任务数，1–300。 |

#### `proof_sessions` · 邀请兑换的浏览器会话

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 会话主键。 |
| `token_hash` | `bytea` | 否 | — | 唯一的会话令牌摘要，固定 32 字节。 |
| `invite_id` | `uuid` | 否 | — | 外键指向 `proof_invites.id`。 |
| `expires_at` | `timestamptz` | 否 | — | 会话到期时间，取邀请到期时间与兑换后 24 小时中的较早者。 |

[访问控制](../code/server/access.ts)兑换时锁住邀请行，同一有效会话再次打开不重复占用名额。创建项目或任务时在同一事务内复核邀请、会话、开关和配额。每份邀请滚动 24 小时最多建 20 个项目，每小时最多启动 5 个任务、每 24 小时最多 15 个，同时受累计上限约束。配额按邀请统计，换设备不会清零。邀请用于授予制作权限，读取项目仍要单独校验项目凭证。

#### `proof_demo` · 匿名访客的固定示例

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `singleton` | `boolean` | 否 | `true` | 主键且只能为真，最多一行。 |
| `digest` | `text` | 否 | — | 预置示例 HTML 的 SHA-256，64 位小写十六进制。 |
| `video` | `text` | 否 | — | 示例录像的 SHA-256，64 位小写十六进制。 |

[示例服务](../code/server/showcase.ts)预先生成页面和录像，按唯一键整体替换这对摘要。访客播放示例无需创建项目或启动模型任务。

### 预算与费用

#### `proof_controls` · 全站开关与预算

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `singleton` | `boolean` | 否 | `true` | 主键且只能为真。迁移时插入一行默认配置。 |
| `paid` | `boolean` | 否 | `true` | 是否允许付费调用。 |
| `images` | `boolean` | 否 | `true` | 是否允许千问生图。 |
| `tasks` | `boolean` | 否 | `true` | 是否接受新的受邀项目和任务。 |
| `run_limit_fen` | `integer` | 否 | `200` | 单次任务预算，非负，单位为人民币分。 |
| `day_limit_fen` | `integer` | 否 | `1000` | 全站每日预算，非负，单位为人民币分。 |
| `total_limit_fen` | `integer` | 否 | `3000` | 全站累计预算，非负，单位为人民币分。 |

#### `proof_charges` · 付费请求的预留与结算

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `id` | `uuid` | 否 | `gen_random_uuid()` | 流水主键。 |
| `run_id` | `uuid` | 否 | — | 外键指向 `runs.id`。 |
| `provider` | `text` | 否 | — | 限 `deepseek` 或 `qwen`。 |
| `created_at` | `timestamptz` | 否 | — | 预留时由应用传入数据库语句时间，决定每日预算归属。 |
| `reserved_micro` | `integer` | 否 | — | 请求预留额，正整数，单位为百万分之一元。 |
| `used_micro` | `integer` | 否 | — | 当前计入预算的金额，与预留额同单位。 |
| `state` | `text` | 否 | `'held'` | `held`、`unknown` 计入全部预留额，`rejected` 计零，`settled` 必须为正额。 |

[费用服务](../code/server/budget.ts)按 **1 分 = 10,000 个计量单位**换算。在启用计费保护时，先在 `READ COMMITTED` 事务里锁住控制行，再用新语句汇总任务、上海时区当日及累计费用。通过上限检查后先提交预留，再请求供应商。明确拒绝才归零，调用结果未知或服务中断时仍占预算。结算只更新 `held` 行，实际金额超过预留会暂停后续付费调用。表中默认值是初始化值，运维可以调整。

### 迁移与索引

#### `proof_migrations` · 已应用的数据库迁移

| 字段 | 类型 | 可空 | 默认值 | 含义与约束 |
| --- | --- | :---: | --- | --- |
| `version` | `integer` | 否 | — | 迁移编号主键。 |
| `applied_at` | `timestamptz` | 否 | `clock_timestamp()` | 执行时间。 |

[migrate](../code/server/db/index.ts) 在事务内按当前 schema 名取得 PostgreSQL 事务级 advisory lock，逐项跳过已有版本。DDL 和迁移记录一起提交，避免并发启动重复迁移。[迁移定义](../code/server/db/schema.ts)依次引入项目和版本基础表（v1）、底稿关联及模型用量（v2）、等待与验收记录（v3）、发布及历史恢复（v4），以及[邀请](../code/server/db/invites.ts)和[预算](../code/server/budget.ts)（v5）。

14 个主键和 13 个唯一约束各有一个唯一索引，另外 10 个显式 B-tree 索引覆盖下列访问路径。

| 索引 | 表及索引键 | 作用 |
| --- | --- | --- |
| `proof_one_active_run` | `runs ((1))`，仅 `running`、`waiting`，唯一 | 全站最多一个活跃任务 |
| `proof_runs_by_project` | `runs (project_id, created_at)` | 读取项目任务时间线 |
| `proof_started_events` | `events (project_id, run_id)`，仅 `run.started` | 回读原始需求与修改历史 |
| `proof_builds_by_project` | `builds (project_id, created_at, id)` | 按项目枚举构建 |
| `proof_run_builds` | `builds (run_id, created_at, id)` | 取得任务最新候选稿 |
| `proof_run_attempts` | `review_attempts (run_id, sequence)` | 按顺序重放历次验收 |
| `proof_sessions_by_invite` | `proof_sessions (invite_id, expires_at)` | 查询有效会话和剩余名额 |
| `projects_by_invite` | `projects (invite_id, created_at)` | 按邀请统计项目数 |
| `runs_by_invite` | `runs (invite_id, created_at)` | 计算邀请任务频率和总量 |
| `proof_charges_run` | `proof_charges (run_id)` | 按任务查费用明细 |
