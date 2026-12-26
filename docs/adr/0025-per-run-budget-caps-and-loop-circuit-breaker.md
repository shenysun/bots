# 单轮 Run Budget 上限、Loop Circuit Breaker 与混合执行边界

在为 1v1 `Thread`、`Group` 接力与无人值守 `Routine` 引入单轮步数/费用上限及循环熔断器（Spec #102）时，我们延续既有 `Model Tier`（ADR-0014）、零重复状态表（ADR-0012）与隔离 `Run Trace` Sidecar（ADR-0019）的设计约束，确立四条架构决策：

1. **混合执法边界：单飞锁 `PreToolUse` 钩子 + `ApprovalCoordinator` 步数/循环暂停，配合 SDK 原生 `maxBudgetUsd` 硬兜底**：
   - **步数上限与 `Loop Circuit Breaker`**：由单轮唯一状态拥有者 `RunBudgetGuard` 统一记账，并经 Claude Agent SDK `Options.hooks`（`PreToolUse`、`PostToolUse`、`PostToolUseFailure`）拦截全部主线程与子代理（`agent_id`）工具调用。步数计数跨主线程与所有子代理全局累计；连续重复相同 `(toolName, canonicalInputHash)` 调用（默认 3 次）与连续工具失败（默认 5 次）按执行通道（`agent_id ?? 'main'`）独立跟踪，避免并发子代理相互干扰。
   - **单飞审批锁与父查询强终止**：`RunBudgetGuard` 维护单飞审批互斥锁（`pendingApproval`），防止并发工具或并发子代理在等待审批期间重复弹出多张审批卡或重复叠加额度；所有等待者在审批结算后必须重检状态。触发阈值时，`PreToolUse` 钩子（`timeout` 设为 `Math.ceil(approvalTimeoutMs / 1000) + 30` 秒并合并 `run.controller.signal` 与钩子 `signal`）经 `ApprovalCoordinator` 发起不可会话豁免的 `category: 'run_budget'` `Execution Approval`。用户点击继续（`allow_once`）时授予一段与初始生效上限等量的步数额度（`stepGrant = initialEffectiveMaxSteps`）并重置触发通道的循环计数，钩子仅返回 `{ continue: true }`（绝不设置 `permissionDecision: 'allow'`，以免绕过下游 `canUseTool`、`Desktop Host` 与 `Routine Write Guard` 审批）；用户点击停止（`deny`）、审批超时或主动取消时，无论触发来自主线程还是子代理，均先锁存 `RunBudgetStopInfo` 再同时返回 `{ continue: false, stopReason }` 并中止父 `query()` 的 `abortController`，确保父查询零额外模型调用立即停机。
   - **费用上限与多 Bot `Group` 账本**：不在服务端自建易过时的模型单价表，直接将生效 `maxSpendUsd` 透传给 SDK `Options.maxBudgetUsd`（不额外设置经验性的 `options.maxTurns` 乘数公式，避免截断用户审批续跑；若上游 SDK 返回 `error_max_turns` 则如实映射为独立停机原因 `'turn_cap'`）。鉴于 SDK 规定 `options.maxBudgetUsd` 仅计本次 `query()` 新增开销，而恢复会话后的 `SDKResultMessage.total_cost_usd` 包含历史 transcript 累计值，1v1 恢复会话绝不将累计 `total_cost_usd` 误作单轮消费；`Group` 接力每步均为全新会话（`sdkSessionId: null`），交互式 `Group` 轮次在启动时锁定已选发言成员非空覆写上限的最小值（否则回退交互默认；`Routine` 触发沿用 `Routine` 覆写），由 `RunBudgetGuard` 维护显式接力账本按步累加 `total_cost_usd` 并在启动下一位发言 `Bot` 前扣减剩余 `maxBudgetUsd`（耗尽则直接停机）。触发 `error_max_budget_usd` 后本轮干净停机，用户通过在对话中续发消息或在 `Activity Feed` 点击重试开启新一轮预算。
2. **显式覆写配置、整数美分存储与例程创建/更新防自我提权**：
   - 在 `bots_bots` 与 `bots_routines` 新增两列可空覆写字段（`max_steps_per_run INT NULL`、`max_spend_cents INT NULL`，迁移 `0023_run_budget_caps.sql`），以整数美分存储避免浮点精度漂移；存储 `null` 表示继承下级/服务端默认（不表示关闭上限）。生效优先级沿用 `ADR-0014`：`routine.cap ?? bot.cap ?? serverDefault(isRoutine)`。
   - 服务端默认上限由严格校验的 YAML 与环境变量提供（`orchestrator.budgets.*` / `BOTS_RUN_*`：交互式默认 `maxSteps = 50`、`maxSpendUsd = null`；后台 `Routine` 默认 `maxSteps = 20`、`maxSpendUsd = $1.00`）；循环熔断阈值（3 / 5）保持内置常量（支持测试注入覆盖）。
   - 用户经自然语言 `Self-Configuration`（`update_self_bot`、`create_bot`、`create_routine`、`update_routine`）配置或清除覆写，`reset_self_bot` 清空为 `null`，市场 `Bot Listing` 快照不包含预算配置，`Profile Drawer` 与 `RoutinesDrawer` 仅展示只读徽章（`CODING_STANDARDS.md §5`）。在 `Routine` 运行期间，通过 `update_self_bot`/`update_routine` 调高或清空（`null`）较严上限，或通过 `create_bot`/`create_routine` 显式设置高于对应服务端默认值的宽松上限，均须经 `Routine Write Guard` 审批，且绝不改变当前已在途轮次的锁定预算。
3. **零新通知/审计表：复用 `chat.run.cancelled`、空回合落盘与隔离 Sidecar**：
   - 预算/循环熔断结束的轮次必须保留部分输出并维护 transcript 完整性：1v1 通过 `persistInterruptedTurn` 闭合未决 `tool_use`（零文本零工具停机时显式写入带稳定 `uuid` 的空助手条目供 Sidecar 挂载），`Group` 在 `runTrace.budgetStop` 存在时亦落盘该轮助手消息（含零文本零工具场景），并抑制 `continueAfterApply` 自动续跑；在 `bots_chat_runs` 写入 `status: 'cancelled'` 与 `errorCode: 'RUN_BUDGET_EXCEEDED' | 'RUN_LOOP_DETECTED'`，在状态落盘后再广播 `chat.run.cancelled`（`CODING_STANDARDS.md §1`），并于事件顶层与 `ChatMessageDto.runTrace.budgetStop` 携带结构化停机信息（同时更新 `@bots/client-core` `hasReply` 使零文本零工具停机消息即时上屏）。
   - 在 `TurnTraceRecord` Sidecar 新增可选 `assistantMessageId` 与 `budgetStop` 字段，`deliverSettledSessionMessages` 在会话存在历史条目时即加载 `turn-traces`，`projectTranscriptToMessages` 同时支持按 `toolCallId` 与 `assistantMessageId` 挂载 `runTrace.budgetStop`，不新建数据库表（延续 `ADR-0019`）。
4. **`Activity Feed` 与 `Routine Digest` 统一 `budget_stopped` 状态及 5 次自动暂停**：
   - 在 `ActivityItemStatus`、`RoutineLastRunStatus` 与 `RoutineDigestFailureStatus` 新增 `'budget_stopped'`（`RoutineDigestCounts` 新增 `budgetStopped`，同步更新 `digestFormat.ts` 与相关测试夹具）。`RoutineDispatcher` 将 `RUN_BUDGET_EXCEEDED` / `RUN_LOOP_DETECTED` 记为 `budget_stopped`、触发终端 Push 与桌面告警，并计入 `consecutiveFailures`（连续 5 次自动暂停例程，防止周期性死循环例程反复消耗预算）。

## Considered Options

- **新建独立的 `BudgetPauseCoordinator`、`bots_run_budget_events` 表及专用 `chat.budget.respond` / `chat.run.budget_stopped` 协议**：被放弃；与 `ApprovalCoordinator`（多端实时同步、超时、Web Push、桌面通知、Telegram 回调）严重重复，违背 `ADR-0012` 零重复待处理/审计表原则。
- **在服务端自建模型 Token 单价表以在流式响应中途按估算美元软暂停**：被放弃；SDK `SDKAssistantMessage` 流式块未提供最终结算费用，自建单价表会随模型与代理升级快速失真，不如直接使用 SDK 原生 `options.maxBudgetUsd`（与托管 `modelPricing` 保持一致）并在停机后通过续发/重试恢复。
- **同时设置 `options.maxTurns = Math.min(500, effectiveMaxSteps * 5)` 经验乘数兜底**：被放弃（Round 2 评审裁剪）；`maxTurns` 计数对话轮次而非工具步数，与 `stepGrant` 续跑额度语义冲突且在 `maxSteps = 200` 时会过早截断合法续跑。
- **在首期加入双步交替循环（`A-B-A-B-A-B`）检测器与额外 YAML 熔断阈值矩阵**：被放弃（Round 1 评审裁剪）；连续相同调用（3 次）与连续工具报错（5 次）已覆盖核心死循环场景。
- **让 `budget_stopped` 例程不计入 `consecutiveFailures`**：被放弃；若某定时例程每次触发均陷入死循环耗尽 `$1.00`，不自动暂停将导致周期性持续扣费。
