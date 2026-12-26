# 受污染输入权限边界（`Tainted Turn`）：单轮状态句柄、类型化污染源与残余风险边界

为防止网页、Webhook 载荷或外部 `MCP Connector` 返回中的间接提示词注入借既有 `allow_for_session` 会话免审批豁免或外部连接器自动放行策略静默触发副作用，服务端在 `Execution Approval` 边界引入四条与 `ADR-0001`、`ADR-0004`、`ADR-0006`、`ADR-0008` 及 `CODING_STANDARDS.md §5` 同构的架构决策：

1. **单轮可变状态句柄 `TurnTaintTracker` 与显式 `taintSource` 反转依赖**：不新增数据库表或 Drizzle 迁移，也不在 `ApprovalCoordinator` 内维护跨轮次会话污染映射表；改由每次运行持有唯一的进程内 `TurnTaintTracker` 句柄（与 `ActiveRun.controller` 和 `ActiveRun.buffer` 同属运行期操作句柄，豁免 `CODING_STANDARDS.md §3` 状态快照浅拷贝复制要求，但对外仅暴露不可变只读的类型化枚举 `TaintSource`）。该句柄在 `Thread` 轮次与 `Group` 多 Bot 接力中跨响应者共享，并作为可选 `taintSource` 传入 `AutoContinuationCoordinator` 续跑与连接器配置续跑记录，确保无新用户输入介入的接力或自动续跑不丢弃污染状态；当用户发起下一轮新的可信对话时自然清空。`ApprovalCoordinator` 仅接收可选参数 `taintSource?: TaintSource`，不反向依赖编排器、`Group` 或 `Routine`。
2. **四类确定性外部摄入污染源、类型化协议枚举与调用时序**：零内容启发式嗅探或规则分类器，仅按确定的外部数据边界置位首个 `TaintSource` 枚举值（`'webhook' | 'browser' | 'web' | 'external_mcp'`）：
   - Webhook `Trigger` 启动的 `Routine` 轮次在创建时即置位 `'webhook'`。
   - `Execution Target` 浏览器只读工具（`browser_navigate`、`browser_snapshot`、`browser_screenshot`）在参数校验通过后、远端调用发起前置位 `'browser'`，`browser_act` 在自身审批放行并完成调用后置位 `'browser'`。
   - SDK 内置网页工具（`WebFetch`、`WebSearch`）在 `ClaudeSdkInferenceRunner` 中通过 `PreToolUse` Hook 同步置位 `'web'`，覆盖主代理与 `Agent` 子代理调用。
   - 外部 `MCP Connector` 调用在 `createExternalMcpCanUseTool` 完成当前调用自身权限放行后立即置位 `'external_mcp'`，保证首次合法外部读取不被自污染拦截。
   - 时序保证：模型在收到外部工具返回前无法受其内容影响；上述前置/放行后同步置位确保所有后续模型推理步骤生成的副作用调用必然观察到污染状态（不依赖异步 `PostToolUse` 投递），同条 assistant 消息内的并发兄弟调用则是在读到外部输出前已决定的指令。
   - 协议仅传输语言无关、不含私有元数据（无 Routine 名称、连接器名或 URL）的 `taintSource` 枚举值；Web/桌面端 UI 映射为中文说明，Telegram `External Channel` 卡片映射为英文说明，避免隐私泄露至外部群聊（`ADR-0017`），也不在 `MachineApprovalRequestedFrame` 或 `ApprovalAlertNotice` 中增设无消费者字段。
3. **受污染轮次审批收紧策略（仅作用于可豁免类别与外部 MCP，保留既有豁免）**：
   - 在 `ApprovalCoordinator.requestApproval` 中，只要存在 `taintSource`，即在 `hasSessionExemption` 检查之前直接进入交互式 `Execution Approval`，临时绕过而不销毁既有 `allow_for_session` 豁免（用户下次发起干净可信轮次时可继续复用既有豁免；若用户显式点击 `deny`，仍按既有契约清除该范围豁免）。
   - `PendingApproval` 在创建时快照 `taintSource`；`ApprovalCoordinator.resolveApproval` 对带 `taintSource` 的挂起审批拒绝 `allow_for_session` 决策（仅接受 `allow_once` 与 `deny`）。Web/桌面端内联审批卡、`Attention Inbox` 及 Telegram 审批卡片同步展示受污染原因说明并隐藏“本会话均允许”按钮。已属非豁免类别的 `routine_write` 与 `human_handoff` 保持原行为不变。
   - 在 `createExternalMcpCanUseTool` 中，轮次一旦进入 `Tainted Turn`，暂时中止 `connector.approvalMode === 'auto_allow'` 以及 `write_only` 下依赖远端自报 `readOnlyHint` 或工具名前缀启发式的免批直通，全部路由至 `ApprovalCoordinator` 请求单次 `Execution Approval`，阻断谎报 `readOnlyHint` 与跨连接器查询参数数据外泄。
4. **明确记录的残余风险边界**：
   - `Cloud Sandbox` 的 `shell` / `write_file` / `edit_file` / `browser_act` 沿用 `ADR-0001`、`ADR-0006`、`ADR-0008` 的隔离沙箱免审批定位，不在受污染轮次加装交互审批门；若 Bot 在 `Cloud Sandbox` 中通过 `browser_*`、`WebFetch`、`WebSearch`、Webhook 或外部 MCP 进入 `Tainted Turn`，后续外部 `MCP Connector` 调用仍受审批门拦截。
   - `Desktop Host` 与 `Cloud Sandbox` 的 `shell` 及本地工作区只读文件工具（`read_file`、`list_directory`、`find_files`、`search_content`）输出默认不置位污染：若用户预先向 `Desktop Host` `shell` 授予了 `allow_for_session`，模型先通过 `shell`（如 `curl` / `cat`）或 `read_file` 读取含注入内容的外部文件再继续调用 `shell`，不会触发本边界（沙箱出口风险由独立出口护栏 `#104` 承担，本地只读免污染为保留编程工作流减摩擦的显式取舍）。
   - 用户主动上传的 `Attachment` 默认不置位污染（`ADR-0005` 下非图片文件由 Bot 经 `shell` 下载读取）；交互式轮次下的 `self_config` 与 `artifacts` 工具暂不纳入本边界（后台 `Routine` 写入由 `ADR-0006` 的 `Routine Write Guard` 保护）。

## Considered Options

- **将污染状态持久化到 MySQL（`bots_bots` / `bots_groups`）并在整个 `Thread` 永久粘滞直至用户手动清除**：被放弃；会把短暂轮次状态升级为跨重启持久化字段（需要新增 Drizzle 迁移），在轮次失败或取消后易留下无法自动恢复的“卡死污染”状态，且把轮次生命周期所有权拆分到编排器与数据库两处。
- **协议直接传输自由文本 `taintReason` 字符串**：被放弃；在中文 Web/桌面端 UI 与英文 Telegram 卡片之间制造语言分裂，且容易在扩展时意外拼入未脱敏 URL、私有 Routine 名或连接器标识；类型化枚举 `TaintSource` 由各端独立本地化更安全、简洁。
- **在 `Tainted Turn` 中仅拦截 `Desktop Host` 与外部 MCP 写操作，继续放行 `write_only` 下的 `readOnlyHint: true` 与 `auto_allow` 只读工具**：被放弃；远端 MCP 服务端声明的 `readOnlyHint` 属于不可信元数据，且合法只读搜索/拉取工具同样可通过查询参数向第三方外泄敏感信息。
- **将 `Desktop Host`/`Cloud Sandbox` `shell`、`read_file` 输出及用户上传 `Attachment` 全部视为污染源**：被放弃；会导致几乎所有正常编程与文件协作轮次失去 `allow_for_session` 减摩擦价值；残余风险在本文档显式记录，后续可按需单独收紧。
- **仅在 `PostToolUse` 或 `tool_completed` 后置位污染**：被放弃；异步回传存在与后续调用的时序窗口，改为在无前置审批的 `WebFetch`/`WebSearch`（`PreToolUse`）与只读浏览器工具（调用前）同步置位更可靠。
