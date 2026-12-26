# 技能工坊（`Skill Workshop`）无状态草稿提取与确定性密钥守卫

为支持用户从已有 `Thread` 或 `Group` 对话中一键提取并沉淀可复用的 `Skill`（Spec #105），同时严格延续 `ADR-0007`（单文件 Markdown `Skill`、多实例无状态部署、`bots_skills` 唯一真值）、`ADR-0010`（`Bot Listing` 公开快照脱敏边界）与 `CODING_STANDARDS.md §5`（仅在安全与信任边界使用确定性代码门禁），确立三条架构决策：

1. **无状态服务端转录提取（`skills.draftFromSession`）与独立写入通道（`skills.create`），不新增数据库表与第二套 Playbook 格式**：
   - 服务端不落库保存临时草稿，也不向目标 `Thread` 或 `Group` 注入合成对话消息；`skills.draftFromSession` 通过 `orchestrator.deliverSessionMessages` 读取用户自有会话的已结算消息（天然排除在途轮次，兼容已归档会话且不触发取消归档），按显式字段白名单仅提取 `role`、群聊发言人展示名、`content` 与脱敏后的工具摘要（`name` / `summary` / `status`），严格排除 `thinking`、`attachments`、`routineMeta`、`runTrace` 与原始工具 `input`/`output`。
   - 草稿生成抽象为可注入接口 `SkillDraftGenerator`，默认实现 `AnthropicHttpSkillDraftGenerator` 沿用 `AnthropicHttpGroupResponderRouter` 的单次 Anthropic `/v1/messages` HTTP 适配模式（复用 `BOTS_LLM_MODEL`、`ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL`，缺凭据时返回 `SERVICE_UNAVAILABLE`）；生成结果经统一归一化（裁切字段长度、生成不与现有激活技能冲突的 kebab-case `slug`、按 UTF-8 字节上限截断并校验 `SkillDraftDtoSchema`）后返回前端审阅编辑。
   - 用户确认保存后走 `skills.create` WS RPC（与 `Self-Configuration` 的 `create_skill` 共享同一套 `slug` 派生、密钥校验、受影响 `Bot` Lease 释放与 State-before-Broadcast 逻辑），直接写入既有 `bots_skills` 与 `bots_bot_skills` 表。

2. **两级确定性密钥与 PII 守卫（`skill-secret-guard`）覆盖技能写入与 `Bot Listing` 发布**：
   - 在转录发往草稿模型前、模型输出返回前、技能持久化前与 `Bot Listing` 公开快照发布前复用同一套确定性模式扫描与脱敏引擎，且返回的所有诊断摘要（`SkillSafetyFinding` / `ListingSafetyFinding`）严禁回显命中的原始凭据文本。
   - **硬拦截级（高置信凭据）**：涵盖 PEM 私钥块、主流服务商密钥前缀（`sk-` / `sk-ant-` / `gh[pousr]_` / `github_pat_` / `AKIA` / `xox[baprs]-` / `rtk_` 等带最小长度约束的模式）、非占位符 `Bearer` 令牌、含内嵌 `user:pass@` 的 URL 以及排除常见占位符后的显式凭据赋值。命中硬拦截项时，WS `skills.create`、MCP `create_skill` / `update_skill`（扫描本次修改字段）均返回 `VALIDATION_ERROR` 拒绝落库；`Bot Listing` 在 `MysqlListingStore.publishListing` 事务内与 `InMemoryListingStore.publishListing` 内对公开快照的全部文本字段（`name`、`description`、`systemPrompt` 与全部 `bundledSkills` 的 `name`/`description`/`content`）执行同样校验，彻底消除预览与发布之间的 TOCTOU 窗口，并在 `listings.preview` 中对称返回全部 `block` 与 `warn` 发现供 `PublishListingDialog` 预先阻断或提示。
   - **非阻塞警告级（软 PII）**：邮箱地址、电话号码与内网/回环 URL 在发往草稿模型的转录摘录阶段采用隐私优先默认策略——先以类型化占位符脱敏并记入 `redactions`（`target: 'transcript'`），避免外发真实联系信息；在技能保存（`skills.create`、`create_skill`、`update_skill`）及模板发布预览（`listings.preview`）阶段仅作非阻塞警告，不阻断用户手动保留合法联系信息或示例地址。

3. **长耗时 WS RPC 单次超时覆盖与每实例单飞防重（诚实界定多实例语义）**：
   - `WsClient.call(method, params, onResult?, options?)` 新增稳定第四参数 `options?: { timeoutMs?: number }`（默认仍为 15 秒，保持既有二/三参调用不变），`skills.draftFromSession` 客户端使用 45 秒超时、服务端 `AbortController` 使用 40 秒截止时间，确保服务端超时返回 `REQUEST_TIMEOUT` 始终早于客户端超时断开；同时监听客户端连接 `close` 事件立即中止出站请求。
   - 服务端使用进程内 `Set<string>` 为单用户执行单飞并发保护（重复并发返回 `RATE_LIMITED`，并在 `try / finally` 中清除定时器、解绑 `close` 监听并释放锁）。该保护与 `routes/voice.ts` 一致，仅提供**单实例**防双击与防重语义，不替代跨实例分布式配额锁。

## Considered Options

- **点击“存为技能”时向当前 `Thread` 注入一条隐藏或可见的聊天指令让 Bot 调用 `create_skill`**：被放弃；会污染已完成的 `Thread` 对话记录、在有运行中轮次时触发 `SESSION_BUSY`、意外取消已归档会话的归档状态、唤醒闲置 `SessionLease`，且无法在落库前提供可视化审阅、编辑、脱敏报告与多 Bot 勾选挂载。
- **新增 `bots_skill_drafts` 草稿表持久化未保存草稿**：被放弃；草稿生命周期仅限于单次审阅弹窗，新增表与 Drizzle 迁移违背零冗余状态原则并扩大清理与合并冲突面。
- **仅在 `ws/listing-handlers.ts` 先调用 `previewListing` 做密钥检查再调用 `publishListing`**：被放弃；`publishListing` 在 MySQL 事务内重新读取 `Bot` 与 `Skill` 构建快照，处理器层预检存在 TOCTOU 竞态窗口，必须将阻断门禁下沉至仓储层快照构建后、写入前。
- **在 `skills.create` 客户端返回后手工合并 `state.skills` / `state.bots`**：被放弃；服务端严格遵循 `CODING_STANDARDS.md §1`（State-before-Broadcast），`skills.updated` 与 `bots.updated` 事件必然在 RPC 响应前送达，客户端无需维护第二套本地归并逻辑。
