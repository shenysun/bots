# 渠道绑定只读入站模式与按绑定钉选 `Desktop Host` 执行路由

在扩展 `Channel Binding（渠道绑定）` 支持只读入站模式（`inboundOnly`）与按绑定钉选特定 `Desktop Host`（`preferredMachineId`）时（Spec #108），服务端延续 `ADR-0004`、`ADR-0017` 与 `ADR-0018` 的确定性信任边界，采用三条正交决策：

1. **双层强制的 `inboundOnly` 零出站边界（保留 `ADR-0017` 拥有者独占触发权）**：
   - `bots_channel_bindings` 与 `bots_channel_pairing_codes` 新增 `inbound_only` 布尔列（默认 `false`），允许用户在生成配对码时即声明只读入站（避免 `/pair` 确认回复先发往只读外部聊天），也可随时经确定性设置 UI 与 `channels.bindings.update` 切换，绝不暴露给 LLM `Self-Configuration`。切换 `inboundOnly` 不破坏已存 `notifyProactive` 偏好，但运行期由 `inboundOnly` 绝对覆盖。
   - 出站拦截同时在调用点（早退出）与出站队列执行点（权威兜底）生效：`ChannelBridge` 在入站提示（非拥有者群提示、排队提示、忙碌/目标失效/路由错误提示）、`/pair` 确认与 `resolveEligibleBindings` 过滤 `inboundOnly`；`deliverChannelText`、`deliverChannelTextOrThrow` 与 `ChannelApprovals.deliverApprovalCards` 在出站队列任务执行前按 `(channelId, externalChatId)` 重新核查绑定状态，消除切换瞬间与队列排队的竞态窗口。
   - 只读入站绑定触发的 `Execution Approval` 仅路由至 Web/桌面端对话流与 `Attention Inbox`（及同一目标下其他非只读绑定），绝不向该只读聊天发送 Telegram 审批卡片。将活跃绑定切换为 `inboundOnly: true` 时，`ChannelApprovals.reconcileActiveChannels` 走独立的仅内存移除路径（从 `tracked.deliveries` 移除该投递而不进入发送 `editMessageText` 的 `stripDeliveries`），`handleCallbackQuery` 入口同步核查 `inboundOnly` 并直接静默丢弃（不调用 `resolveApproval`、不调用任何 Telegram API），兑现落库生效后零新增出站 API 调用的承诺（不含切换前已在网络传输中的请求）；既有历史卡片上的旧按钮虽在客户端仍可见，但在服务端已立即失效。
   - `Routine Digest`（`resolveDigestDmDeliveryTarget`、前端 `listEligibleDigestDmBindings` / `resolveSavedDigestBindingStatus`）将 `inboundOnly` 私聊绑定视为不可投递（错误码 `binding_inbound_only`），与 `channel_disabled` 处理方式一致，保留配置并显式告警/记录 `lastError`，防止跨 Bot 摘要泄漏至只读聊天。
   - 保持 `ADR-0017` 拥有者独占入站触发边界不变（群聊仍仅响应拥有者的 `@Bot` 提及或回复），避免以只读模式为由向第三方群成员开放对用户 `Desktop Host` 与私有记忆的提示词注入面；不新增独立 `Activity Feed` 表，入站消息直接写入既有 `Thread` / `Group`。
2. **按绑定严格钉选 `Desktop Host`（复用 `TurnTargetOverride` 单轮严格锁机契约）**：
   - 仅在 `bots_channel_bindings` 新增可空 `preferred_machine_id varchar(64)`（默认 `null`，不加入配对码表；重新配对已有外部会话时重置为 `null` 以防跨目标残留旧机器钉）。写入 `channels.bindings.update` 时确定性校验该 `machineId` 归属当前用户，不存在或跨用户时返回 `NOT_FOUND`（与 `channel-handlers.ts`、`machine-handlers.ts` 保持一致）。
   - 当 `ChannelBridge.handleMessageUpdate` 分发来自含非空 `preferredMachineId` 绑定的入站消息时，向 `SessionOrchestrator.startChatTurn` 传入既有 `turnOverrides: { target: { targetPreference: 'prefer_desktop', preferredMachineId: binding.preferredMachineId } }`，完整复用 `ADR-0004` 的单轮严格锁机语义（覆盖 `Bot` 默认 `preferredMachineId` 及 `targetPreference`，但严格服从 `Bot.executionEnabled: false` 与全部 `Execution Approval` 边界；目标机器离线或关闭远程使用时返回 `available: false` 的不可用执行目标，绝不静默回退至其他 `Desktop Host` 或 `Cloud Sandbox`）。该覆盖仅作用于来自该绑定的入站轮次（含其 `PendingMessage` 排队与 `Group` 接力），不影响 Web/桌面端、`Routine` 与 `AutoContinuation` 续跑。
3. **设备移除级联清空与游标防死循环**：
   - `deleteDesktopHost`（MySQL 事务内与内存仓储）删除 `Desktop Host` 时同步清空该用户下指向该 `machineId` 的 `bots_channel_bindings.preferred_machine_id = null`；`handleMachinesRemove`（覆盖离线与在线 `revokeMachine` 两条路径及并发断连兜底）与 `machine-gateway.ts` 握手取消清理在存在受影响绑定时广播 `channels.updated`。
   - `ChannelBridge.handleMessageUpdate` 显式捕获 `InvalidTurnOverrideError` 并推进游标（`advanceCursor: true`），防止在 `machines.remove` 与入站消息并发竞态下导致 Telegram 轮询器无限重试卡死。

## Considered Options

- **让绑定 `preferredMachineId` 软继承 `Bot.targetPreference`（仅覆盖 `preferredMachineId`，不强制 `prefer_desktop`）**：被放弃；当 `Bot` 默认处于 `auto` 且钉选机器离线时，软继承会静默回退至账号下另一台在线 `Desktop Host`，击穿多机隔离预期；当 `Bot` 处于 `cloud_only` 时钉选则静默无效。复用既有 `TurnTargetOverride` 严格锁机契约使产品语义与 `/target desktop <machine>` 保持一致且零新增路由分支。
- **在切换 `inboundOnly: true` 时调用 `editMessageText` 擦除历史审批卡片按钮**：被放弃；虽可消除历史消息上的可见按钮，但会在开启只读模式后额外发出出站 Telegram API 请求；改为立即从内存吊销投递并在 `handleCallbackQuery` 入口静默拦截，兼顾零出站承诺与权限吊销。
- **在 `inboundOnly` 群聊中放开非拥有者群成员消息摄入**：被放弃；第三方群消息会直接进入受信任的 `Thread`/`Group` 上下文并触发 `Bot` 推理与工具调用，违背 `ADR-0017` 的防提示词注入边界，需单独安全评估后再行考虑。
- **在 `bots_channel_pairing_codes` 同时保存 `preferred_machine_id`**：被放弃；配对行 UI 无需暴露机器选择器，额外增加配对期校验、消费期失效机器兜底与设备删除级联复杂度；仅保留 `inbound_only` 以杜绝 `/pair` 确认回复泄漏。
- **绑定切换为 `inboundOnly: true` 时像 `deleteBinding` 一样自动清空 `bots_digest_settings.channel_binding_id`**：被放弃；切换只读常为临时静音操作，比照 `channel_disabled` 保留原绑定引用并在 UI 与服务端显式阻止发送、恢复双向后即可继续使用，更符合用户直觉。
