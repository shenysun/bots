# 交互产物（Artifact）单一实体、MCP 显式写入与不透明源沙箱预览

`Artifact（交互产物）` 是由 `Bot` 生成、归属于用户且保留修订历史的独立可渲染/可交互内容（`html`、`markdown`、`svg`、`mermaid`）。系统采用单一 `Artifact` 实体承载分屏预览与侧边栏固定视图（Space = 已固定的 `Artifact`），不另建 `Space` 表与第二套 CRUD；同用户下任意 `Bot` 均可读写并迭代更新用户的 `Artifact`，每个修订版本记录 `authorBotId` 与可选来源 `sourceSessionId`（`Thread` 或 `Group`），删除来源会话不误删已固定产物。`Artifact` 创建与更新仅通过显式 MCP 工具完成（`artifact_create`、`artifact_update`、`artifact_get`、`artifact_list`、`artifact_pin`），服务端严格遵循 `State-before-Broadcast` 先落库再广播轻量元数据事件，客户端按需拉取版本源码（单版本上限 256 KB，单产物保留最近 50 个版本）；删除操作仅保留在 UI 侧并要求二次确认。

渲染安全边界采用 `iframe srcdoc` + `sandbox="allow-scripts"`（禁止 `allow-same-origin`）叠加严格零外链内联 CSP（`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:`），由浏览器分配不透明源（`null` origin），阻断对宿主 Cookie、`localStorage`、WebSocket 凭据及任意外部网络的访问，并在 Web、`dev:memory` 与 Electron（`file://` renderer）三端零运维成本保持一致。`markdown` 复用现有 `MarkdownContent.vue`，`svg` 走零脚本沙箱，`mermaid` 使用本地打包渲染器（`securityLevel: 'strict'`）。对话流中的内嵌 Artifact 卡片直接复用 `ChatMessageDto.toolCalls` 投影，不新增消息-产物关联表；公开只读分享链接推迟至后续独立 Spec。

## Considered Options

- **将 `Space` 建模为独立容器实体（可拼装多卡片看板）**：被放弃；在当前阶段引入第二套实体、协议与 MCP 工具会显著增加复杂度，违背 `CODING_STANDARDS.md §5` 极简原则；以 `pinned` 状态将单个 `Artifact` 提升为侧边栏常驻全宽视图已覆盖核心看板场景，未来若有组合需求再叠加容器层。
- **前端自动嗅探对话中的 Markdown 代码块并提升为 Artifact**：被放弃；违背 `CODING_STANDARDS.md §5` 拒绝正则/嗅探解析的原则，且无法在后台 `Routine` 运行中稳定复用同一版本历史链路。
- **使用独立子域名托管 HTML Artifact 或放行外部 HTTPS CDN 脚本**：被放弃；独立域名增加本地 `dev:memory` 与 Electron 桌面端的部署与信任链成本；放行外部网络会使内嵌私密业务数据的 Artifact 存在静默外泄风险。
- **拆分不可变 HTML `template` 与可变 JSON `data` 槽供 `Routine` 局部刷新**：被放弃；当前统一采用 `artifact_update` 追加修订版本即可让 `Routine` 刷新 Space，避免过早引入双字段约定与注入协议，后续若高频刷新暴露成本或漂移问题可向后兼容扩展。
- **在侧栏内嵌源码编辑器或提供无确认 `artifact_delete` MCP 工具**：被放弃；迭代修改遵循 Agent-First 交由左侧对话中的 `Bot` 完成，保持 `@bots/ui` 薄层；删除属于破坏性操作，保留在 UI 二次确认边界内。
