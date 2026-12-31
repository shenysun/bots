# Bots

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-%3E%3D10-f69220?logo=pnpm&logoColor=white)](https://pnpm.io)

[English](README.md) | **简体中文**

面向 Web、桌面端与外部渠道的多智能体（Multi-Bot）协作工作台，以**云端推理大脑与远端执行目标解耦**为核心架构。推理层在云端基于 `@anthropic-ai/claude-agent-sdk` 运行并显式禁用宿主机文件与命令工具；所有副作用调用经进程内 MCP 与策略/审批门禁，统一路由至个人 E2B `Cloud Sandbox`、持久化 `Cloud Browser`，或经反向 `Machine Bridge` 接入的本机 `Desktop Host`。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/diagrams/architecture-light.svg">
  <img alt="Bots 云端推理与远端执行解耦架构及信任边界图" src="docs/diagrams/architecture-light.svg">
</picture>

## 架构与核心能力

### 运行时与执行体系

- **云端大脑与远端 `Execution Target` 解耦** — `@anthropic-ai/claude-agent-sdk` 无状态运行在云端控制面，禁绝宿主本地执行；文件、Shell 与浏览器工具经 MCP 路由至空闲自动休眠的 E2B `Cloud Sandbox`、持久化 Playwright `Cloud Browser`（支持实时画面与人工接管），或系统托盘常驻的 Electron `Desktop Host`（经出站反向 `/ws/machine` 建连，具备连接代际围栏与调用幂等墓碑，见 [ADR-0001](docs/adr/0001-decoupled-brain-and-execution-target.md)、[ADR-0004](docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md)、[ADR-0008](docs/adr/0008-persistent-browser-execution.md)、[ADR-0011](docs/adr/0011-cloud-browser-live-view-and-human-handoff.md)）。
- **WS-First 多路复用网关与持久化** — 业务交互收敛于 Fastify 上的单条类型化 WebSocket（`req` / `res` / `event` 帧 + `seq` 游标回放），严格遵循“状态落盘先于广播”。数据层采用 Drizzle ORM + MySQL（强制 `bots_` 表前缀）并与 `dev:memory` 内存仓储完全对等；多模态附件采用零解析 HTTP 流式接入，支持 S3 兼容存储（AWS S3 / 阿里云 OSS / R2 / MinIO）、本地磁盘与内存三驱动（[ADR-0002](docs/adr/0002-ws-first-multiplexed-gateway.md)、[ADR-0003](docs/adr/0003-mysql-with-table-prefix.md)、[ADR-0005](docs/adr/0005-multimodal-attachments-and-zero-parser-handoff.md)）。
- **多 Bot 协作、自动化与多端入口** — 支持 1v1 `Thread`、LLM 路由的多 Bot `Group` 接力、数据库条件抢占的定时/Webhook `Routine`、数据库持久化的可复用 `Skill`、不透明源沙箱预览的交互 `Artifact`（含画廊与能力分享链接），以及支持按绑定钉选主机的 `Omnichannel` 外部渠道桥（[ADR-0006](docs/adr/0006-routines-and-event-triggers.md)、[ADR-0007](docs/adr/0007-reusable-skills-and-native-sdk-loading.md)、[ADR-0009](docs/adr/0009-interactive-artifacts-and-sandboxed-preview.md)、[ADR-0013](docs/adr/0013-stateful-artifacts-and-capability-share-links.md)、[ADR-0017](docs/adr/0017-omnichannel-adapters-and-owner-bound-approval.md)、[ADR-0028](docs/adr/0028-inbound-only-channel-bindings-and-binding-host-routing.md)、[ADR-0030](docs/adr/0030-artifact-gallery-client-covers-and-bridge-selection.md)）。
- **自然语言自配置、分层记忆与 MCP 连接器** — 对话中直接创建与演进 Bot，无需管理后台表单；内置账号级/Bot 级分层记忆、配置驱动的 `Model Tiering`，以及按 Bot 隔离作用域的外部 `MCP Connector`（OAuth 2.1 PKCE/DCR、`mcp.json` 导入与 Google Workspace 预设，见 [ADR-0014](docs/adr/0014-config-driven-model-tiering.md)、[ADR-0021](docs/adr/0021-per-bot-mcp-connector-scoping-and-native-deferral.md)、[ADR-0029](docs/adr/0029-google-workspace-mcp-presets-and-oauth-boundary.md)）。

### 安全与可靠性边界

- **跨端内联 `Execution Approval`（执行审批）** — 只读工具免批直通；涉及写入、Shell 与浏览器副作用的调用在派发前挂起，向拥有者的所有在线端（Web、移动端、桌面端及拥有者绑定的外部渠道）广播内联审批卡片，并保证单次结算语义（[ADR-0004](docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md)、[ADR-0017](docs/adr/0017-omnichannel-adapters-and-owner-bound-approval.md)）。
- **确定性信任边界** — 为 `Cloud Sandbox` 与 `Browser Profile` 默认启用 SSRF 出口防护，对受污染输入实施单轮 `Tainted Input` 权限边界，在 `Desktop Host` 上提供废纸篓安全删除与破坏性操作预览，并以临时进程环境变量方式注入脱敏 `Execution Secrets`（[ADR-0022](docs/adr/0022-ssrf-egress-guard-for-cloud-sandbox-and-browser-profile.md)、[ADR-0023](docs/adr/0023-tainted-input-authority-boundary.md)、[ADR-0024](docs/adr/0024-trash-safe-deletion-and-destructive-preview.md)、[ADR-0026](docs/adr/0026-masked-execution-secrets-injection.md)）。
- **有界执行与可追踪性** — 为单聊、群聊与无人值守例程强制单轮步数/费用预算上限与循环熔断器，并基于既有对话记录与隔离 Sidecar 派生单轮 `Run Trace`（[ADR-0019](docs/adr/0019-transcript-derived-run-trace.md)、[ADR-0025](docs/adr/0025-per-run-budget-caps-and-loop-circuit-breaker.md)）。

### 验证体系与可移植性

- **分层防篡改验证门禁** — 串联静态守卫、Vitest 单测/契约/接缝测试、Playwright E2E、TLA+ 形式化状态模型（覆盖 `Execution Approval`、`Machine Bridge` 代际围栏与 `Thread` 租约重连同步）以及按路径触发的可靠性清单，由 Git Hooks 与 [verify](.agents/skills/verify/SKILL.md) 统一编排（[ADR-0016](docs/adr/0016-layered-verification-and-tamper-resistant-gates.md)、[CODING_STANDARDS.md](CODING_STANDARDS.md)、[reliability-checklist.json](docs/verification/reliability-checklist.json)）。
- **声明式迁移与复用** — 支持将单个 Bot 或整个工作区导出为确定性、可入 Git 的 YAML `Workspace Bundle` 并以零静默提权、跨表原子方式回导，同时提供不可变脱敏的 `Bot Listing` 快照（[ADR-0010](docs/adr/0010-bot-listing-immutable-snapshots-and-hybrid-voice.md)、[ADR-0031](docs/adr/0031-declarative-workspace-bundle-export-import.md)）。

## Monorepo 结构

```text
apps/
  server/       Fastify WS 网关、编排层、MCP 策略门禁、Drizzle ORM (MySQL / Memory)
  web/          Vue 3 + Vite Web 客户端
  desktop/      Electron 桌面端薄壳 + 主进程 Machine Bridge 与 Desktop Host 执行器
packages/
  protocol/     Zod 协议与共享领域契约（@bots/protocol）
  client-core/  跨端鉴权、WS 客户端、重连同步与附件传输（@bots/client-core）
  ui/           Web 与桌面端共享的 Vue 组件库（@bots/ui）
tests/          Playwright E2E 套件、夹具与 TLA+ 状态模型（tests/models/）
scripts/        静态守卫、变更可靠性检查与验证门禁脚本
docs/
  adr/          架构决策记录（ADR）
  agents/       Issue 追踪、分流标签与并行 Spec 合并规范
  diagrams/     架构图源文件与导出的明暗主题 SVG
  verification/ 按路径触发的可靠性检查清单
config/
  bots.example.yaml  配置模板
```

## 快速开始

### 环境要求

- Node.js `>= 22.0.0`
- pnpm `>= 10.0.0`

### 1. 安装依赖并配置模型密钥

```bash
pnpm install
cp config/bots.example.yaml config/bots.local.yaml
```

在已忽略提交的 `config/bots.local.yaml` 中填入 `llm.anthropic`（`apiKey` / `authToken` 及可选 `baseUrl`）。

### 2. 本地启动

零依赖内存模式启动（无需安装 MySQL 或配置对象存储）：

```bash
pnpm dev:memory
```

若已在 `config/bots.local.yaml` 中配置 `database.mysqlUrl`（MySQL 8+），可按完整持久化模式启动：

```bash
pnpm dev
```

## 常用命令

```bash
pnpm check              # 静态守卫、全仓 build / typecheck / 单测与门禁自检
pnpm test:e2e:smoke     # Playwright 冒烟 E2E 测试
pnpm test:e2e           # 全量 Playwright E2E 测试
pnpm test:models        # 运行 TLA+ 状态模型并校验源码锚点
pnpm review:checklist   # 按变更路径检查可靠性清单
```

## 架构与工程文档

- 领域术语表：[GLOSSARY.md](GLOSSARY.md)
- 编码与并发规范：[CODING_STANDARDS.md](CODING_STANDARDS.md)
- 架构决策记录：[docs/adr/](docs/adr/)
- Agent 协作与 Spec 规范：[docs/agents/](docs/agents/)
- 验证与 E2E 指南：[tests/README.md](tests/README.md) · [reliability-checklist.json](docs/verification/reliability-checklist.json)

## License

[MIT](LICENSE)
