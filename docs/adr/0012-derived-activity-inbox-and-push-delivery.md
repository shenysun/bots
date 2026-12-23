# 基于单一权威状态派生的 Attention Inbox、Activity Feed 与可选 VAPID Push 投递

在 Phase 2 引入跨会话 **Attention Inbox（待处理收件箱）**、**Activity Feed（动态流）** 与后台推送通知（Spec #71）时，我们采用三条正交决策，延续 WS-First（ADR-0002）与 Thin Plumbing（`CODING_STANDARDS.md §5`）：

1. **零重复状态表，直接从既有单一权威派生**：不新建 `notifications` 或 `activity_events` 审计表，也不维护已读/未读/归档 CRUD 状态机。`Attention Inbox` 由 `ApprovalCoordinator` 内存中待决的 `Execution Approval`（保留展示摘要与过期时间）经 `attention.list` 与同步 `attention.updated` 广播实时派生；`Activity Feed` 直接在现有 `bots_routine_runs` 表上增量扩展状态、目标、`chat_run_id`、截断摘要/错误、结束时间与耗时列。
2. **配额计账与运行历史解耦，杜绝双行与 1 小时误删**：为 `bots_routine_runs` 增加 `counted_toward_quota` 布尔列。`tryConsumeAutomaticRunQuota` 仅统计 `counted_toward_quota = true` 且在 1 小时窗口内的记录，不再执行 1 小时硬删除，并返回 `{ allowed, routineRunId? }` 经 `routine-webhooks.ts` 与 `RoutineDispatcher` 透传，使自动触发在同一行上原地收尾；`manual`、`rate_limited` 与 `missed` 记录写入 `counted_toward_quota = false` 的独立单行。历史保留采用独立有界策略（每用户最多 200 条或 30 天），所有提前退出分支（`aborted`、`skipped_busy`、`target_missing` 与调度异常）均必须落盘终态，避免永久停留在 `running`。
3. **可选 VAPID Web Push + 桌面主进程原生告警，默认静默成功例程**：`apps/server` 内置可选 `web-push`（VAPID）投递服务与 `bots_push_subscriptions` 表（未配置 VAPID 密钥时优雅禁用，无需独立推送微服务）；订阅端点强制鉴权绑定、精确归属校验、HTTPS 与私有/回环 SSRF 拦截、登出清理、单用户订阅上限及 `404`/`410` 失效自动剪枝。`apps/desktop` 继续拒绝渲染层 Web `notifications` 权限，统一由主进程 `DesktopLifecycleController` 消费 `machine.approval.requested` 与 `machine.activity.notified` 发送前台抑制、去重、截断并支持冷/热启动 `NAVIGATE_SESSION` 深链的原生系统通知。默认仅对挂起 `Execution Approval`、失败 `Routine` 与自动暂停 `Routine` 触发推送（成功运行保持安静），多端采用全设备投递策略。

## Considered Options

- **新建独立的 `notifications` / `activity_events` 表及扇出服务**：被放弃；这会造成与 `ApprovalCoordinator` 和 `bots_routine_runs` 的双份真相源，引入额外状态同步与违背 `CODING_STANDARDS.md §5` 的 CRUD 复杂度。
- **首版仅做桌面通知与浏览器隐藏标签页 `Notification` API，推迟 VAPID Web Push**：被放弃；无法覆盖关闭标签页的 PWA 后台审批与失败告警场景，而内嵌可选 VAPID 投递在零新微服务前提下完整闭环。
- **对所有 `Routine` 成功运行默认发送推送**：被放弃；高频例程会造成严重通知噪音，默认仅告警需要用户关注的挂起审批、失败与自动暂停状态。
