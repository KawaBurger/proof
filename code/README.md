# Proof 开发指南

## 在本机试用

准备 Node.js 22.19 或更新版本、npm、Docker 和 Docker Compose v2。启动 Docker 后，从仓库根目录执行以下命令。首次安装依赖和构建镜像需要联网或已有缓存。

```sh
cd code
npm ci
npm run setup
npm run build
npm start
```

打开 [本地工作台](http://127.0.0.1:4617/)，选择「试用固定示例」。**这条路径无需模型密钥**，会构建咖啡点单页、启动 Chromium、操作购物车并录制验收视频。若页面未就绪，可查看[健康检查](http://127.0.0.1:4617/api/health)。

以下命令均在 `code/` 下运行。`npm run setup` 会根据 [.env.example](.env.example) 创建仅当前用户可读写的 `.env`，生成数据库密码，启动 PostgreSQL 17，构建两个执行镜像并迁移数据库。已有的 `.env` 会保留。

## 启用 AI 制作

在本机 `.env` 填写所需配置，然后重启工作台。请勿提交密钥或将其粘贴到需求中。使用真实模型会产生费用，本机开发模式不启用公网的用量限制。

| 变量 | 用途 |
| --- | --- |
| `DEEPSEEK_API_KEY` | 使用 Pi 生成、修改和修复项目，规划浏览器操作，判定功能和视觉结果 |
| `DASHSCOPE_API_KEY` | 生成候选设计稿、应用配图和参考图重绘。用 `PROOF_QWEN_REGION` 选择与密钥匹配的 `beijing` 或 `singapore`，默认北京 |
| `PIXABAY_API_KEY` | 搜索和导入图库图片。测试使用模拟响应 |

模型可能收到需求、相关源码和项目素材。验收时，模型还会收到经过遮罩的页面截图和筛选过的页面状态，其中可能包含测试输入、数字和选项。请使用虚构数据试用。

## 代码导航

| 目录 | 职责 |
| --- | --- |
| [web](web/) | React 工作台、点选修改、预览和验收回放 |
| [server](server/) | HTTP 接口、SSE 事件、任务调度、项目和版本存储 |
| [server/agent](server/agent/) | Pi 接入、设计与开发技能、受限文件操作 |
| [server/acceptance](server/acceptance/) | 验收条件、操作决策、功能判定和视觉检查 |
| [executor](executor/) · [verifier](verifier/) | 离线构建镜像与 Playwright 验收镜像 |
| [tests](tests/) · [experiments](experiments/) | 回归测试、隔离环境集成测试与可复现实验 |

## 开发与验证

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 构建一次前端，再以监听模式启动服务端。前端修改后需重新构建 |
| `npm run build` | 运行 TypeScript 检查并构建工作台 |
| `npm test` | 运行离线测试，跳过缺少外部依赖的用例 |
| `npm run test:integration` | 完成本机初始化后，在临时数据库 schema 和独立产物目录中运行真实构建与浏览器测试 |
| `npm run bundle` | 按[发布清单](deploy/source-files.txt)校验文件并生成部署包与 SHA-256 摘要，输出到 `.proof/releases/` |

两条测试命令均不调用付费模型。将 `PROOF_TEST_CADDY` 设为本机 Caddy 可执行文件的绝对路径，可在集成测试中加测三个域名的 HTTPS 分流。

## 数据与部署

- **本机数据**　PostgreSQL 保存项目、消息、任务、版本和用量。`.proof/builds/` 保存源码快照、HTML、图片、截图和录像。备份时请同时保留两者。项目访问凭证保存在浏览器中，清除站点数据后可能无法重新打开项目。
- **停止与恢复**　按 Ctrl+C 停止工作台，`npm run db:stop` 停止数据库并保留数据卷。再次启动时先执行 `npm run db:up`，再执行 `npm start`。
- **网络边界**　工作台、预览和数据库默认只监听本机的 4617、4618、55438 端口。本机直接使用 Docker，验收浏览器未开启内层沙箱。**请勿将本机端口转发到公网。** 公网部署需使用独立执行账户、浏览器沙箱和分离的 HTTPS 来源。

[单机部署](deploy/README.md) · [独立执行服务](deploy/runner.md) · [备份与恢复](deploy/recovery.md)
