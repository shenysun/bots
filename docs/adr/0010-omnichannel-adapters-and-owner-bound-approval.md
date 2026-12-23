# 进程内外部渠道桥、一次性配对绑定与拥有者独占审批边界

在接入 `External Channel（外部渠道）` 实现完整双向 IM 通信时，服务端采用三条与既有架构一致的边界决策：

1. **进程内 `ChannelBridge` 监听 `WsConnectionRegistry` + 单活轮询拓扑 + 两阶段异步回收**：外部渠道桥直接运行于服务端进程内，在 `orchestrator.start()` 之前向 `WsConnectionRegistry` 注册内部用户事件监听器（在 `broadcastFrame` 零 WS 客户端短路之前触发，经隔离的 `try/catch` 与按外部会话串行出站队列执行，防止慢网络或单渠道异常阻塞主 WS 广播）。该设计在进程存活期间提供尽力而为（best-effort）的零前端在线投递，覆盖 IM 发起轮次、多 Bot 群接力（`chat.relay.step`）、`Routine` 结果与自动暂停通知及 `Execution Approval` 卡片；进程重启期间不保证跨重启持久化出站队列，与进程内 `ApprovalCoordinator`、`MachineRegistry` 一致。首期面向单活轮询实例（提供 `CHANNELS_ENABLED` 开关供多副本场景禁用从节点轮询，并在遇到 Telegram `409 Conflict` 时置通道状态为 `error` 退避告警），同一 `channelId` 的启停、更新与删除遵循 `CODING_STANDARDS.md §2` 两阶段异步回收（`releasing: Promise<void>`）。
2. **凭据与配对归属确定性信任边界（非 LLM `Self-Configuration`）**：首期直接实现 Telegram Bot API 原生 `fetch` 长轮询（零新增运行时依赖、无需公网 HTTPS 回调域名，兼容 `dev:memory` 与内网部署；持久化保留 `provider` 列以便后续无痛扩展飞书/Slack，但首期不提前抽象通用多渠道接口）。用户级渠道凭据经既有 `connectorEncryptionKey`（AES-256-GCM）加密落库，仅经确定性设置 UI 与 WS RPC 写入，绝不经由 LLM 对话暴露明文。外部会话必须通过 10 分钟单次有效的 `/pair <code>` 绑定；验证码校验、目标存在性检查与绑定写入在同一 MySQL 事务内原子完成，同账号允许重绑切换目标，跨账号已有绑定一律拒绝。
3. **跨会话防碰撞幂等、原子单槽背压、持久化游标与拥有者独占多端审批**：外部入站 `clientMessageId` 使用 `(channelId, externalChatId, externalMessageId)` 的确定性 SHA-256 摘要，消除 Telegram `message_id` 跨群碰撞；通过 `SessionOrchestrator.startChatTurn` 内部原子参数 `rejectIfPending` 与 `onRunClaimed` 回调，在绝不静默覆盖已占单槽 `PendingMessage` 的前提下精确建立 `runId -> bindingId` 来源映射（配合 `chat.run.started` 中的 `routineMeta` 区分 `Routine` 来源）。Telegram `update_id` 游标持久化于渠道表，仅在单批处理结算后推进（忽略/未授权/忙碌拒绝的更新正常推进避免死循环，意外异常则不推进并退避重试；重启重放由 DB `clientMessageId` 与幂等审批回调兜底）。`Execution Approval` 覆盖 `ApprovalCoordinator` 统一发出的全部审批请求（含 `Desktop Host` 与外部 MCP 写工具），回调载荷编码为 `ap:<1|s|d>:<approvalId>`（<= 41 字节，低于 Telegram 64 字节上限），按 `(approvalId, bindingId)` 追踪全部已投递卡片（含 `userId`、`sessionId`、`runId` 与拥有者身份），无条件投递至目标全部绑定会话（与 `notifyProactive` 默认关闭的隐私边界解耦），回调强制校验拥有者身份、`resolveApproval` 结果与 `expiresAt`，并在任一端结算、解绑、删目标或删渠道时同步清理卡片按钮。

## Considered Options

- **将外部渠道拆分为独立 Sidecar 网关进程并作为虚拟 `/ws` 客户端接入**：被放弃；该方案需要在 `ADR-0002` 60 秒短效 `wsTicket` 之外新增长期服务端鉴权凭据、按用户维护多条持久 WS 连接并额外编排交付顺序，同时破坏单进程 `pnpm dev:memory` 的零运维开发体验。
- **在首期仅实现一个渠道前先抽象通用多渠道 `ChannelAdapter` 接口并同步接入飞书 / Bot Email**：被放弃；在单一平台跑通前抽象接口易引入猜测性方法与过度设计；Bot Email 涉及 MX/SMTP/DKIM/MIME 运维负担，留待后续迭代。
- **使用公网 Webhook 接入 Telegram，或在多副本部署下直接运行主动-主动长轮询**：被放弃；公网 Webhook 阻断本地开发与内网自托管；多副本主动-主动轮询需引入数据库渠道租约与跨进程事件/审批分发总线，待 `ApprovalCoordinator` 与 `MachineRegistry` 整体升级为多副本架构时统一演进。
- **默认开启所有 Web/桌面端对话向外部绑定群聊的主动镜像（`notifyProactive: true`）**：被放弃；会将用户在 Web 端的私密 1v1 或群聊输出意外泄露到外部群，改为默认关闭（仅回传 IM 发起轮次、`Routine` 触发轮次及所有 `Execution Approval`），由用户通过 `channels.bindings.update` 按绑定显式开启。
- **允许绑定群聊内任意成员通过 `@Bot` 触发并审批**：被放弃；第三方成员的群消息会构成对用户 `Desktop Host` 与私有记忆的提示词注入风险，首期默认限定仅绑定拥有者可触发且拥有者永久独占审批权。
