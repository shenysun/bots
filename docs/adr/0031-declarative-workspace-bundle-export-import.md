# 声明式工作区配置包（`Workspace Bundle`）导出导入：HTTP 确定性 YAML、零静默提权与跨表原子落库

为支持用户将单个 `Bot` 或整个工作区配置（人设、`Model Tier`、`Run Budget`、已挂载 `Skill`、`Group`、`Routine` 定义及脱敏 `MCP Connector` / `Execution Secret` 声明）导出为可纳入 Git 版本管理与跨部署迁移的声明式文件并安全回导（Spec #121），我们在 `ADR-0002`、`ADR-0006`、`ADR-0007`、`ADR-0010`、`ADR-0014`、`ADR-0021`、`ADR-0025`、`ADR-0026` 与 `ADR-0027` 确立的边界上新增五条架构决策：

1. **单文件确定性 YAML 导出 + YAML/JSON 兼容导入，走鉴权 HTTP 端点（零数据库迁移）**：
   - 导出仅输出带版本号（`schemaVersion: 1`）的确定性单文件 YAML（`.yaml`），复用服务端既有 `yaml` 依赖，以块标量序列化多行 `systemPrompt`、`Skill` 正文与 `Routine` 提示词以获得清晰 `git diff`；因 JSON 是合法 YAML 1.2 子集，导入侧通过同一解析器同时兼容 YAML 与 JSON，并强制 `maxAliasCount: 0`（防 YAML 别名炸弹）与 `uniqueKeys: true`。
   - 完整工作区（最多 100 个 32 KiB `Skill` 加 `Bot`/`Group`/`Routine`）可突破 `/ws` 的 `CLIENT_WS_MAX_PAYLOAD_BYTES`（1 MiB）上限；遵循 `ADR-0002` 文件载荷边界，所有预览、导出下载与导入应用均通过鉴权 HTTP 端点（`/api/portability/*`，路由常量与请求/响应 Schema 统一沉淀于 `@bots/protocol`，复用 `resolveSession`、`PlatformBridge.fetch` 与 `Content-Disposition: attachment`）承载。
   - **对称容量边界（单一字节上限 + 既有字段真值上限）**：不虚构数据库不存在的 `Bot`/`Group`/`Routine`/`Connector`/`Secret` 数量上限，仅沿用协议与自配置既有真值上限（`MAX_SKILLS_PER_USER = 100`、`MAX_SKILLS_PER_BOT = 20`、`SKILL_CONTENT_MAX_BYTES = 32_768`、`Bot.systemPrompt <= 16_000` 字符与自配置对齐、`Routine.prompt <= 16_000` 字符、`Group.memberBots` 1..20、`Routine.mentionBotKeys <= 20`），并以 `PORTABILITY_MAX_BUNDLE_BYTES = 6 MiB` 作为导出与导入的唯一对称体积上限。超出 6 MiB（或字段超限）的工作区在导出预览中标记 `blocked: true` 并报告精确字节超额与单 `Bot` 导出引导，在导出下载与导入接口对称返回 `413 PAYLOAD_TOO_LARGE`（字段超限返回 `422 VALIDATION_ERROR`），确保任一合法导出必然可完整回导。
   - 不新增数据库表或 `slug` 列迁移，避免跨模块 Drizzle 变更冲突；Bundle 内部通过确定性 `key` 建立跨实体引用，已归档的 `Bot` 与 `Group` 不纳入导出（单个已归档 `Bot` 首期禁止导出），非归档 `Group` 中残留的已归档成员在导出时过滤并记入预览警告，过滤后无剩余成员的 `Group` 及其 `Routine` 一并跳过并显式报告，确保导出产物始终满足 `memberBotIds.length >= 1` 契约。

2. **显式白名单投影与双向零 TOCTOU 密钥守卫**：
   - 导出构建器采用严格字段白名单，彻底剥离 `Thread`/`Group` 对话记录、`Run Trace`、`User Memory`、`Bot Memory`、`Bot.memoryNotes`、`Attachment`、`Artifact`、`Share Link`、`preferredMachineId`、`sdkSessionId`、`Execution Secret` 密文、`MCP Connector` 加密请求头/`headerKeys`/OAuth 状态、`Routine` Webhook 密钥哈希与运行态字段（`nextRunAt`、`lastRunAt`、`lastError`、`consecutiveFailures`）、`Channel Binding` 与 `Bot Listing`。
   - 外部连接器 URL 复用 `Bot Listing` 的 `sanitizeConnectorUrl` 剥离认证信息、查询参数与片段，并将内网/回环地址置空同时在导出预览中输出非阻塞警告（避免意外将内网拓扑提交至 Git 仓库）。
   - 导出预览、导出下载、导入预览与导入应用四个边界均复用 `skill-secret-guard` 扫描全部自由文本字段（`Bot`、`Skill`、`Group`、`Routine`）：高置信凭据一律硬拦截（`422 VALIDATION_ERROR`，返回脱敏位置摘要且绝不回显原始凭据），软 PII 仅在预览输出非阻塞警告。

3. **导入零静默提权与安全默认态**：
   - 无论是 `clone` 还是 `merge` 模式，新创建的 `Bot` 永不自动挂载账号内已有的 `MCP Connector` 或 `Execution Secret`，仅在预览与结果清单中按 `slug`/`name` 标注 `existing` 或 `missing` 交由用户在既有授权界面显式挂载；`merge` 更新既有 `Bot` 时严格保留其原有 `connectorIds`、`secretIds`、`preferredMachineId`、`memoryNotes`、`sdkSessionId` 与 `Thread` 历史。
   - 所有新创建的 `Routine` 一律以 `enabled: false`、`nextRunAt: null` 落库，防止导入备份或他人配置后立即触发无人值守定时费用或副作用；`merge` 更新既有 `Routine` 时保留原 `enabled` 与既有 Webhook 密钥哈希（若从定时切换为 Webhook 则生成新随机哈希、置为 `enabled: false` 并在结果清单提示轮换密钥后启用；若一次性 `once` 触发时间已过期则置为 `enabled: false` 并附带警告而非中断整包导入）。

4. **非破坏性 `clone`/`merge`、单事务跨表落库与 HTTP 后置 WS 扇出**：
   - 首期仅提供非破坏性 `clone`（单 `Bot` 默认：创建派生 `Bot`，遇同名活跃 `Bot`/`Group` 追加确定性 ` (Copy)`/` (Copy N)` 后缀并裁剪至 100 字符以避免后续 `merge` 产生歧义，去重 `Skill` slug 至 63 字符内）与 `merge`（工作区默认：按 `isDefault`、`Skill.slug`、唯一去首尾小写 `Bot`/`Group` 名称、唯一 `(target, name)` 匹配更新，多条重名歧义时降级为新建并明确告警），不支持会级联软删除未列出实体的破坏性 `replace`。
   - 抽取共享 MySQL 行锁助手 `lockUserRow(tx, userId)` 供 `MysqlSkillStore`、`MysqlListingStore` 与新增的跨表仓储 `MysqlPortabilityStore` 复用；导入规划器 `buildImportPlan` 为纯函数，预览与落库共用同一实现；MySQL 在单一 `FOR UPDATE` 事务内跨 6 张表（`bots_bots`、`bots_skills`、`bots_bot_skills`、`bots_groups`、`bots_group_members`、`bots_routines`）原子读写并复用既有行映射器，In-Memory 在单次同步事件循环回合内完成读取、规划、配额校验与 Map 写入（读写间零 `await`），确保两个后端均具备全成功或全回滚的原子性与结构对等。
   - 因首次出现由 HTTP 路由触发多实体领域变更的场景，服务端在 `/api/portability/import/apply` 施加单用户进程内在途防重锁（`429 RATE_LIMITED`），并在事务提交后严格按 `CODING_STANDARDS.md §1` 顺序执行：先对所有受影响活跃 `Bot`（含因 `merge` 原地更新 `Skill` 而受影响的未直接修改 `Bot`）`await orchestrator.releaseLeasesForBot(botId)`，再向该用户活跃 WS 连接扇出已落盘的 `bots.updated`、`groups.created`/`groups.updated`、`skills.updated` 与 `routines.updated`，最后返回 HTTP `200`。

5. **人工独占 UI/HTTP 信任边界**：
   - 遵循 `CODING_STANDARDS.md §5` 与 `ADR-0010`/`ADR-0026` 先例，导出与批量导入不暴露给 LLM `Self-Configuration` MCP 工具，防止间接提示词注入外泄整站配置或批量篡改多个 `Bot`、`Skill` 与 `Routine`。

## Considered Options

- **导出多文件目录或 ZIP 压缩包**：被放弃；ZIP 为二进制块破坏 `git diff` 且需新增压缩依赖，多文件目录同步在浏览器/移动端受限且需额外桌面端原生目录选择 IPC。
- **通过 `/ws` RPC 传输导出与导入载荷**：被放弃；违背 `ADR-0002`，含多技能的完整工作区体积可超过 `CLIENT_WS_MAX_PAYLOAD_BYTES`（1 MiB）导致连接被 `1009` 强断。
- **同时提供 `?format=json` 导出格式**：被放弃；YAML 1.2 原生兼容解析 JSON 导入，仅导出规范 YAML 可在保证 Git 友好块标量 diff 的同时将确定性导出测试矩阵减半。
- **在协议层额外增设 100 `Bot` / 100 `Group` / 200 `Routine` 人造数量上限或将 `systemPrompt` 放宽至 60,000 字节**：被放弃（Round 2 评审否决）；与既有数据库无数量上限及自配置 16,000 字符上限脱节，且联合极大值会反向撑破 6 MiB 体积上限；改由唯一 6 MiB 体积上限配合既有字段真值上限保证对称可回导。
- **在 `bots_bots` / `bots_groups` 新增持久化 `slug` 列以支持重命名后合并**：被放弃；需引入 Drizzle 迁移并改动所有 Bot/Group 创建、更新、DTO 与 MCP 路径，首期以 `isDefault` + `Skill.slug` + 唯一名称匹配（歧义时降级新建并告警）即可零迁移落地。
- **在导入时自动按 `slug`/`name` 挂载账号已有 `MCP Connector` 或 `Execution Secret`，或支持破坏性 `replace` 模式**：被放弃；导入他人或外部仓库的配置包时静默挂载凭据等同于权限提升，而 `replace` 删除缺失 Bot/Group 会级联软删除 `Routine` 与 `Channel Binding` 并隐藏 `Thread` 历史，首期严格保持非破坏性与显式人工挂载。
