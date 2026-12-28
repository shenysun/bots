# 远端工具执行的脱敏密钥注入（`Execution Secret`）：临时进程环境变量、人工独占挂载与执行边界脱敏

> 编号说明：主分支当前最新为 `ADR-0023`，并行进行中的规格分支预留了 `0024` 与 `0025`，故本决策顺延编号为 `0026`。

为避免 `Bot` 在 `Cloud Sandbox` 或 `Desktop Host` 执行 `shell` 命令调用第三方 API 时将原始凭据暴露给 LLM 上下文、间接提示词注入、`Run Trace` 或持久化 `Thread` 记录（Spec #103），我们在 `ADR-0001`、`ADR-0004`、`ADR-0021`、`ADR-0022` 与 `ADR-0023` 确立的边界上新增四条核心架构决策：

1. **单次命令级临时进程环境变量注入（`shell.secrets` + `envs`），放弃命令字符串占位符宏替换**：
   - `MachineShellArgsSchema`（`@bots/protocol`）与 `computer-mcp` 的 `shell` 工具新增可选参数 `secrets?: string[]`（最多 20 个唯一密钥名），由 `Bot` 显式声明当次命令所需的已挂载 `Execution Secret`，并在命令中以标准环境变量语法（`$SECRET_NAME`、`${SECRET_NAME}`、`process.env.SECRET_NAME`、`os.environ["SECRET_NAME"]` 或 Windows `%SECRET_NAME%`）引用。
   - 服务端仅在执行边界将已校验的密钥解密为临时 `Record<string, string>`，经 E2B `sandbox.commands.run(command, { cwd, timeoutMs, envs })` 或 `Desktop Host` 单次 `spawn(..., { env: { ...process.env, ...secretEnv } })` 注入当次子进程，绝不写入沙箱持久环境或磁盘文件，绝不拼入 `command` 字符串（避免含引号、`$`、反引号或换行符的密钥引发 Shell 注入与解析破坏，也避免明文出现在 `/proc/<pid>/cmdline` 中）。
   - 密钥名强制满足 POSIX 大写环境变量格式（`/^[A-Z][A-Z0-9_]{1,63}$/`），并在 `@bots/protocol` 静态禁止覆盖危险操作系统与运行时变量（`PATH`、`HOME`、`USER`、`LOGNAME`、`SHELL`、`PWD`、`OLDPWD`、`TMPDIR`、`TEMP`、`TMP`、`IFS`、`ENV`、`BASH_ENV`、`CDPATH`、`GLOBIGNORE`、`PS1`、`PS4`、`PROMPT_COMMAND`、`NODE_OPTIONS`、`NODE_PATH`、`NODE_EXTRA_CA_CERTS`、`PYTHONSTARTUP`、`PYTHONPATH`、`PERL5OPT`、`RUBYOPT`、`JAVA_TOOL_OPTIONS`、`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY` 及其小写形式，以及前缀 `LD_`、`DYLD_`、`BASH_FUNC_`、`BOTS_`、`CLAUDE_`、`ANTHROPIC_`、`E2B_`），防止劫持二进制加载或绕过 `ADR-0022` 出口代理。
   - 密钥值长度限制为 4 字符至 4096 UTF-8 字节，禁止包含 NUL 字节（`\x00`，与操作系统 `envp` C 字符串不兼容），允许常规多行内容（如 PEM 私钥）。
2. **账号级加密只写存储、人工独占逐 `Bot` 挂载与目标范围限制**：
   - 新增 `bots_execution_secrets`（`id`、`user_id`、`name`、`description`、`encrypted_value`、`target_scope`、`created_at`、`updated_at`，唯一约束 `uq_bots_execution_secrets_user_name`）与 `bots_bot_secrets`（`bot_id`、`secret_id`、`created_at`，唯一约束 `uq_bots_bot_secrets_bot_secret`）。首期不存储 `value_hint`，避免弱掩码泄露密钥片段；删除采用硬删除，在事务内捕获受影响活跃 `Bot` 后立即清除密文与挂载关系，调用方先 `await releaseLeasesForBot` 再广播 `secrets.updated` 与 `bots.updated`（`CODING_STANDARDS.md §1`）。
   - 加密密钥复用 `CONNECTOR_ENCRYPTION_KEY ?? SESSION_SECRET`，通过 HKDF-SHA256 配合独立盐值 `bots-execution-secrets-v1` 派生 32 字节 AES-256-GCM 密钥（不新增必填环境变量；若轮换根密钥需配套重加密迁移）。
   - `BotDto.secretIds`（默认 `[]`）是 `Bot` 与 `Execution Secret` 挂载边的唯一拥有者（对齐 `ADR-0021`）。所有密钥的创建、轮换、删除及逐 `Bot` 挂载均为严格人工独占的确定性 UI/WS 操作（`CODING_STANDARDS.md §5`），绝不通过 `self_config` MCP 工具向 `Bot` 开放，防止被注入的 `Bot` 自助挂载其他密钥。`deleteBot` 与 `resetBotToDefaults` 清理 `bots_bot_secrets` 关联行而保留账号级密钥。
   - 每个密钥支持 `targetScope`（`'both' | 'cloud_sandbox' | 'desktop_host'`，默认 `'both'`）。`buildBotSystemPrompt` 仅向该 `Bot` 注入**已挂载**密钥的 `name`、`targetScope` 与经控制字符清理的 `description`（最长 200 字符），绝不暴露未挂载密钥或密钥值，UI 明确提示名称与说明对已挂载 `Bot` 可见。`computeBotConfigFingerprint` 纳入 `secretIds` 与已挂载密钥元数据以确保租约刷新。
3. **`Machine Bridge` 能力协商、审批后实时二次校验与截断/墓碑前双端脱敏**：
   - `MachineHelloFrame` 新增可选字段 `supportsSecretInjection?: boolean`，新桌面端固定上报 `true`，服务端在 `RegisteredMachineConnection` 按每次握手记录（旧桌面端缺省为 `false`，保持 `ADR-0022` 服务端先于桌面端升级兼容）。`MachineCallCoordinator` 在派发携带密钥的调用前校验 `conn.supportsSecretInjection === true`，未声明能力的旧桌面端直接 fail-closed 返回 `EXECUTION_ERROR`，绝不向不具备注入与脱敏能力的旧客户端发送明文密钥。
   - `MachineCallFrame` 新增顶层可选 `secretEnv?: Record<string, string>`（与 `args` 分离，不进入审批卡预览或工具摘要，与 `args` 合并计入入参字节预算）。密钥解析推迟至审批放行及连接校验之后实时读取仓储并二次校验密钥仍存在、仍挂载于当前 `Bot` 且仍匹配当前 `Execution Target`；审批挂起期间被删除或卸载的密钥直接 fail-closed，被轮换的密钥自动注入新值。
   - 共享纯 JS 脱敏器 `scrubSecrets` 置于 `@bots/protocol`（零 `node:*` 依赖），按最长优先匹配原始值、`encodeURIComponent(v)`、去填充 Base64（长度 `>= 6`）与 JSON 转义串并替换为 `[REDACTED:<NAME>]`。
   - 截断前脱敏字节谓词：对 `Cloud Sandbox` 完整 `stdout`/`stderr` 先脱敏再执行 64 KiB `truncateUtf8WithMarker`；对 `Desktop Host` 的 `createBoundedCollector(maxBytes, { extraBytes, scrub })`，令 `extraBytes = max(utf8ByteLength(v))`（上限 4096 字节），采集最多 `maxBytes + extraBytes + 64` 字节并在 `finalize()` 中先对完整采集序列执行 `scrub` 再调用 `truncateUtf8WithMarker(scrubbed, maxBytes)`，从而确保任何起始偏移 `< maxBytes` 的密钥在截断前完整落入缓冲并完全脱敏，杜绝截断边界半截密钥泄露。
   - `MachineCallDispatcher` 在 `enforceResultBudget` 与 `recordTombstone` 之前对类型化结果与错误文本再次脱敏，确保 `Tombstone` 永不留存明文且超 4 MiB 时 fail-closed 为不含密钥的 `PAYLOAD_TOO_LARGE`。服务端由 `SecretExecutionBoundary` 包装器在 `ExecutionTarget` 边界对当前 `Bot` 全部已挂载密钥再对类型化输出（`shell`、`read_file`、`search_content`、`browser_navigate`、`browser_snapshot`、`browser_screenshot` 的 `url`/`title`、`browser_act` 的 `url`/`title`）及 `ExecutionTargetError.message` 脱敏后再返回 Claude Agent SDK，确保模型上下文、`RunBuffer`、`/ws` 事件、`Run Trace` 与 `BotsSessionStore` 持久化记录均不含原始密钥。
4. **密钥调用的 `Execution Approval` 收紧与诚实残余风险边界**：
   - 只要 `shell` 请求了非空 `secrets`：在 `Desktop Host` 上由既有 `DesktopHostExecutionTarget` 审批门触发并一律绕过 `allow_for_session` 会话豁免，强制单次 `allow_once` 交互审批；在 `Cloud Sandbox` 上当轮次处于 `Tainted Turn`（`ADR-0023`）时，由 `SecretExecutionBoundary` 包装器在调用 `SandboxTargetAdapter.shell` 前直接触发单次 `allow_once` 交互审批（无需修改 `SandboxInstance` 或 `ExecutionTargetRouter` 接口）。`secretNames` 透传至 `ToolApprovalMetadata`、`AttentionItem`、`chat.tool.approval.requested` 与 Telegram 审批卡片，并在全部审批表面隐藏“本会话均允许”按钮；既有 `isSessionExemptibleApprovalCategory` 锚点保持不变。
   - 明确声明的残余风险边界：① 干净非受污染轮次下 `Cloud Sandbox` 携带密钥的 `shell` 沿用 `ADR-0001` 隔离沙箱免交互审批定位；② 接收进程环境变量的任意 `shell` 命令在技术上仍可对密钥做任意变换（如逐字符拆分、反转、十六进制编码）、派生继承环境变量的后台子进程或外传至攻击者公网主机（首期通过人工独占逐 `Bot` 挂载、单次显式声明 `secrets`、受污染 `Cloud Sandbox` 单次审批、`Desktop Host` 单次审批与进程组强杀及 `ADR-0022` SSRF 出口防护共同缓释；基于 MITM HTTPS 代理的按域名密码学绑定留待后续评估）；③ 审批后实时二次校验与派发之间存在极窄的最终一致性窗口（首期不引入原子挂载版本号表）；④ 若命令将密钥写入沙箱磁盘后用户卸载或删除密钥但未在上游轮换，历史磁盘文件不会被追溯清理；⑤ `browser_screenshot` 的 JPEG 像素不做 OCR 脱敏；⑥ 用户主动粘贴到对话消息中的明文不纳入执行边界脱敏范围。

## Considered Options

- **在 `shell.command` 中执行 `{{secret:NAME}}` 字面量宏替换或重写为 `${NAME}`**：被放弃；直接替换明文在密钥含引号、`$`、反引号或换行符时会破坏命令甚至导致 Shell 注入，且会将明文暴露在 `/proc/<pid>/cmdline`；改写为 `${NAME}` 在单引号 `'Bearer {{secret:KEY}}'` 内静默失效，而编写 Shell 引号解析器违背 `CODING_STANDARDS.md §5`。
- **在 `self_config` MCP 工具中暴露密钥挂载或管理接口**：被放弃；允许 `Bot` 自主挂载账号内其他密钥会令间接提示词注入直接击穿逐 `Bot` 最小权限边界。
- **使用泛型 `scrubUnknown(unknown)` 递归遍历任意返回对象并保留 `value_hint`**：被放弃；所有工具结果结构均由 `MachineToolResultSchemas` 强类型定义，针对文本字段做类型化脱敏可避免误伤结构化字段或破坏 `browser_screenshot` 的 JPEG Base64 数据，省去 `value_hint` 则消除了弱掩码泄露密钥前后缀的风险。
- **在 `SandboxInstance` / `ExecutionTargetRouter` 上增加云端审批门接口**：被放弃；在 `run-turn.ts` 用 `SecretExecutionBoundary` 包装 `ExecutionTarget` 即可在单一所有权位置同时完成受污染云端审批门、实时权限校验与输出脱敏，避免扩散到沙箱驱动和路由层。
- **把密钥全局注入 E2B `Sandbox.create({ envs })` 环境**：被放弃；个人 `Cloud Sandbox` 由账号下多个 `Bot` 共享工作区且跨轮次常驻，全局注入会破坏逐 `Bot` 隔离并让未声明密钥的普通命令与 `env` 探测直接读取全部密钥。
