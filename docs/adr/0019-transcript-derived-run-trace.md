# 基于既有对话记录与隔离 Sidecar 派生单轮 Run Trace

在引入单轮可折叠 **Run Trace（运行轨迹）**（Spec #115）时，我们延续零重复状态表（ADR-0012）与 Thin Plumbing（`CODING_STANDARDS.md §5`），采用三条正交决策：

1. **严守 `Execution Target` 领域语义，不污染 SDK 主 transcript**：`ToolCallProjection` 与 `ChatMessageDto` 仅新增可选、向后兼容的轨迹字段（`startedAt`、`completedAt`、`durationMs`、`executionTarget` 与 `runTrace`），且 `executionTarget` 严格限定为 `GLOSSARY.md` 与 ADR-0001 定义的两种远端执行环境（`cloud_sandbox` 或 `desktop_host`），绝不将云端服务端内置工具或外部 MCP 连接器归类为 `Execution Target`。`runId` 仅作为 Sidecar 内部幂等键，不暴露在公开 `ChatMessageDto.runTrace` 契约中。对于 1v1 `Thread`，原始 `SessionStoreEntry`（`subpath = ''`）保持原样仅供 Claude Agent SDK 恢复会话，避免注入自定义 entry 破坏 SDK 协议；也不在 `sdkSessionId` 下写非空 `subpath`，以免污染 SDK 通过 `listSubkeys(sdkSessionId)` 读取的子代理目录。
2. **复用 `bots_transcript_entries` 的 `(sessionId = botId, subpath = 'turn-traces')` 隔离 Sidecar**：`Group` 对话已直接将完整 `ChatMessageDto` JSON 持久化在 `(sessionId = groupId, subpath = 'group-messages')`，因此只要在 `appendGroupMessage` 之前挂载轨迹字段，即可零额外写入跨刷新保留。对于 1v1 `Thread`，由于既有仓库接口仅按 `(sessionId, subpath)` 过滤（`projectKey` 仅作来源标识，见 `session-store.ts`），我们在 `(sessionId = botId, subpath = 'turn-traces', entryKey = runId)` 命名空间（与 `sdkSessionId` 隔离）为每轮包含工具调用的已完成或已取消 1v1 轮次写入一条轻量 `TurnTraceRecord`，彻底免除 Drizzle 迁移与新表。写入严格位于 transcript 落盘之后、释放会话租约与 `finishChatRun` 之前，确保满足 `CODING_STANDARDS.md §1`（State-before-Broadcast）。读取 1v1 历史消息时，仅当已结算 transcript 包含 `tool_use` 块才加载 `turn-traces`，且将该异步读取置于 `deliverSettledSessionMessages` 的 `runLog` 一致性重检之前以避免并发结算竞态；历史旧记录无 Sidecar 时仍正常投影顺序、错误、取消态与真实 ISO 时间戳耗时，且不伪造当前 live `Execution Target` 覆盖历史真相。`resetBotToDefaults` 与软删除 `deleteBot` 均延续 1v1 transcript 的既有保留语义，不另建独立删除生命周期。
3. **推迟工作区快照回滚，首期不暴露原始工具输入输出 JSON**：按 #115 裁剪结论，完整 `Cloud Sandbox` 快照与非 git `Desktop Host` 状态回滚因存储成本高、状态边界复杂而整体推迟；首期 `Run Trace` 聚焦已完成与已取消轮次的有序步骤、执行目标、耗时与截断错误摘要（基础设施级 `chat.run.failed` 仍沿用现有错误横幅），不在气泡内展开原始工具入参或完整标准输出，敏感凭据脱敏由独立 Spec #103 承载。

## Considered Options

- **纯前端或纯 transcript 投影，不持久化任何 Sidecar**：被放弃；SDK `SessionStoreEntry` 与 `Activity Feed`（`bots_routine_runs.targetType` 仅为 `bot`/`group`）均不记录 `Cloud Sandbox` 与 `Desktop Host` 归属，刷新 1v1 `Thread` 后将彻底丢失 `Execution Target`，且被取消或批量结果的条目共享同一时间戳会抹平工具实际耗时。
- **在 `bots_chat_runs` 新增 `run_trace_json` 列并加 Drizzle 迁移**：被放弃；需要新增数据库迁移（与并行 Spec 易发生 journal 冲突）、扩展双仓库接口，且仍需维护 `toolCallId` 映射才能与 `SessionStoreEntry` 投影结果关联，不如直接复用 `bots_transcript_entries` 隔离 `subpath`（同 `group-history.ts` 模式）简洁。
- **在 `SessionStoreEntry` 主流（`subpath = ''`）中写入自定义 meta entry**：被放弃；`BotsSessionStore` 直接服务于 Claude Agent SDK 会话恢复，混入非标准 entry 存在 SDK 升级兼容风险。
