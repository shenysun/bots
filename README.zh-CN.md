# Bots

[![GitHub stars](https://img.shields.io/github/stars/shenysun/bots?style=social)](https://github.com/shenysun/bots/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%3E%3D10-f69220?logo=pnpm&logoColor=white)](https://pnpm.io)

[English](README.md) | **简体中文**

面向 Web 与桌面端的多智能体（Multi-Bot）协作工作台。以**云端统一推理大脑 + 远端执行目标解耦**为核心架构，支持通过自然语言持续演化 `Bot` 人设与能力，在个人 `Cloud Sandbox` 或授权接入的本机 `Desktop Host` 上安全执行文件与命令任务。

## 核心特性

- **云端大脑与 `Execution Target` 解耦**：推理编排运行在云端（基于 `@anthropic-ai/claude-agent-sdk`），显式禁用宿主本地文件与命令工具；所有副作用操作通过 MCP 统一路由至个人 E2B `Cloud Sandbox`（空闲自动休眠、按需唤醒）或经 `Machine Bridge` 接入的在线 `Desktop Host`（支持 `auto` / `cloud_only` / `prefer_desktop` 三档路由，见 [ADR-0001](docs/adr/0001-decoupled-brain-and-execution-target.md)、[ADR-0004](docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md)）。
- **自然语言 Self-Configuration（自配置）**：告别复杂配置表单，在对话中直接用自然语言创建新 `Bot`、调整人设与能力，并在 `Profile Drawer（名片抽屉）` 中实时查看生效状态。
- **跨端对话流内联 `Execution Approval`（执行审批）**：在 `Desktop Host` 上只读工具免批直通，`write_file`、`edit_file` 与 `shell` 执行前向所有在线端广播内联审批卡片（允许本次 / 本 `Thread` 豁免同类 / 拒绝），手机或网页端远程操控电脑也能直接确认。
- **1v1 `Thread` 与群聊 `Group` 多 Bot 协作**：支持单聊与群聊路由/多 `Bot` 接力、单会话串行互斥、中途 Stop 取消、断连后台续跑与多端实时同步。
- **零解析多模态 `Attachment（附件）` 链路**：支持选文件、拖拽与剪贴板粘贴截图、无文字纯附件发送、图片灯箱预览与文件卡片下载；图片走模型原生视觉块直看（超上限自动压缩同时保留原图），任意文件附短效签名 URL 交由 Agent 工具自主消费；内置 S3 兼容（AWS S3 / 阿里云 OSS / R2 / MinIO）、本地磁盘与内存三驱动存储（见 [ADR-0005](docs/adr/0005-multimodal-attachments-and-zero-parser-handoff.md)）。
- **分层长期记忆与 MCP 连接器**：支持账号级 `User Memory` 与单 Bot 私有 `Bot Memory`（Mem0 Cloud 或内存模式），以及带 OAuth 2.1（PKCE + DCR）与 `mcp.json` 导入的外部 MCP 连接器。
- **WS-First 多路复用与 Electron 薄壳**：业务交互统一收敛于单条类型化 WebSocket 长连接，Web 端（`HttpOnly` Cookie）与 Electron 桌面端（Bearer + 系统安全存储 + 系统托盘常驻）100% 共享 `@bots/client-core` 与 `@bots/ui`（见 [ADR-0002](docs/adr/0002-ws-first-multiplexed-gateway.md)）。

## Monorepo 结构

```text
apps/
  server/       Fastify + WS 多路复用网关、编排层、MCP、Drizzle ORM (MySQL / Memory)
  web/          Vue 3 + Vite Web 客户端
  desktop/      Electron 桌面端薄壳 + 主进程 Machine Bridge 与 Desktop Host 执行器
packages/
  protocol/     Zod 协议与共享领域类型（@bots/protocol）
  client-core/  跨端鉴权、WS 客户端、状态与附件传输封装（@bots/client-core）
  ui/           Web 与桌面端 100% 共享的 Vue 组件库（@bots/ui）
docs/
  adr/          架构决策记录（ADR-0001 ~ ADR-0005）
config/
  bots.example.yaml  配置模板
```

## 快速开始

### 环境要求

- Node.js `>= 22.0.0`
- pnpm `>= 10.0.0`

### 1. 安装依赖

```bash
pnpm install
```

### 2. 配置模型密钥

复制配置模板为本地配置（`config/bots.local.yaml` 已加入 `.gitignore`，不会被提交）：

```bash
cp config/bots.example.yaml config/bots.local.yaml
```

在 `config/bots.local.yaml` 中填入 `llm.anthropic` 配置（`apiKey` / `authToken` 及可选 `baseUrl`）。

### 3. 内存模式一键启动

无需安装 MySQL、无需配置 S3/OSS（自动回退内存仓储与内存附件存储）：

```bash
pnpm dev:memory
```

若已配置 `database.mysqlUrl`（MySQL 8+），可使用完整持久化模式启动：

```bash
pnpm dev
```

## 常用命令

```bash
pnpm check       # 代码守卫 + 全仓 build / typecheck / test
pnpm build       # 构建所有 packages 与 apps
pnpm typecheck   # 全仓 TypeScript / vue-tsc 类型检查
pnpm test        # 运行全仓 Vitest 单元测试与接缝测试
```

## 架构与领域文档

- 领域术语表：[GLOSSARY.md](GLOSSARY.md)
- 编码与并发规范：[CODING_STANDARDS.md](CODING_STANDARDS.md)
- 架构决策记录：
  - [ADR-0001 — 云端推理与远端执行目标解耦](docs/adr/0001-decoupled-brain-and-execution-target.md)
  - [ADR-0002 — 业务通信全量收敛于单一多路复用 WebSocket 网关](docs/adr/0002-ws-first-multiplexed-gateway.md)
  - [ADR-0003 — MySQL 统一 `bots_` 表前缀规范](docs/adr/0003-mysql-with-table-prefix.md)
  - [ADR-0004 — Electron 主进程独立 Machine Bridge 与跨端内联执行审批](docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md)
  - [ADR-0005 — 多模态附件 HTTP 流式接入、零解析短签交接与 Transcript 去 Base64 化](docs/adr/0005-multimodal-attachments-and-zero-parser-handoff.md)

## License

[MIT](LICENSE)
