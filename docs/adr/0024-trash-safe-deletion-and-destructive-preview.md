# `Desktop Host` 废纸篓安全删除与破坏性操作预览（`delete_path`）

为防止 `Bot` 在响应“清理这个文件夹”等模糊指令时对本机文件造成不可逆的批量误删，我们在 `Desktop Host` 执行与 `Execution Approval` 边界引入四条与 `ADR-0004`、`ADR-0017`、`ADR-0023` 及 `CODING_STANDARDS.md` 同构的架构决策：

1. **专用 `delete_path` 工具、无状态两步 RPC 与能力位快速失败**：
   - 新增面向模型的 `delete_path` 执行工具（保持 `computer-mcp` 静态工具注册表一致；系统提示词仅在 `Desktop Host` 工作区声明并引导使用 `delete_path`，不在 `Cloud Sandbox` 提示词中暴露；若在 `Cloud Sandbox` 被调用，直接返回 `VALIDATION_ERROR` 引导改用 `shell`），配合内部只读机器调用 `preview_delete` 实现无状态两步流程：服务端在发起 `Execution Approval` 前先向 `Desktop Host` 调用 `preview_delete` 获取真实磁盘影响，若路径非法、触碰受保护路径或全部不存在（`NOT_FOUND`）则直接失败且不弹窗打扰用户；仅在用户单次批准后才派发 `delete_path`。
   - `MachineHelloFrame` 新增可选有界 `capabilities?: string[]`（最多 32 项，每项单行且 <= 64 字符）。`@bots/client-core` 保持默认不发送，仅由 `apps/desktop` 真实执行器装配层显式上报 `['delete_path']`，服务端存储于内存 `RegisteredMachineConnection`（无数据库迁移）。若已连 `Desktop Host` 未声明 `'delete_path'` 能力（旧版桌面端），服务端立即返回 `SANDBOX_UNAVAILABLE` 快速失败，避免旧客户端静默丢帧并空等 125s 调用超时。
   - 审批状态单一归属服务端 `ApprovalCoordinator`，`Desktop Host` 保持无状态（仅复用既有 `callId` 幂等 `Tombstone`）。
2. **默认 OS Trash 可恢复删除、零静默降级、双向 `realpath` 路径护栏与测试隔离门禁**：
   - `delete_path` 默认 `permanent: false`，通过 Electron 主进程内置 `shell.trashItem(resolvedPath)` 移入系统废纸篓/回收站（macOS Finder 废纸篓、Windows 回收站、Linux XDG Trash），不引入第三方删除依赖。主进程通过可测试的工厂函数注入 `trashItem`；仅在 `!app.isPackaged` 且显式设置合法可写目录 `BOTS_TEST_TRASH_DIR` 时允许 E2E 重定向到临时目录，打包生产环境一律无条件调用 `shell.trashItem`，避免测试污染宿主真实回收站且绝不向生产暴露重定向面。
   - 当无桌面环境、网络挂载卷或权限原因导致 `shell.trashItem` 失败时，严格返回新增错误码 `TRASH_UNAVAILABLE`，**绝不静默回退为 `fs.rm` 永久删除**。
   - 路径保护在逻辑路径与双向 `realpath` 规范化后统一校验（覆盖 macOS `/tmp -> /private/tmp` 等符号链接祖先），拒绝删除文件系统根目录、用户主目录 `homedir()`、`defaultCwd`、上述目录的任意祖先目录以及 OS Trash 目录（`~/.Trash`、`~/.local/share/Trash`、路径段命中 `$Recycle.Bin`）；对符号链接目标永不解引用遍历，仅删除符号链接本身。
3. **不可豁免的 `file_delete` 分类、Fail-Closed 审批、防漂移校验与输入清洗**：
   - `ExecutionApprovalCategory` 新增 `'file_delete'`，纳入 `isSessionExemptibleApprovalCategory` 非豁免列表（与 `human_handoff`、`routine_write` 并列），永远不提供也不接受 `allow_for_session`，确保任何先前的 `file_write` 或 `shell` 会话免批豁免均无法绕过删除审批。
   - 将 `classifyToolApprovalCategory` 改为显式只读白名单 + 未知工具 fail-closed（抛出 `VALIDATION_ERROR`），且 `DesktopHostExecutionTarget` 执行 `delete_path` 时强制要求有效 `approvalGate`（缺省即拒绝执行）。
   - `preview_delete` 折叠重复与嵌套子路径，递归统计时**不跳过** `node_modules` 或 `.git`（避免隐藏真实删除影响），受限于固定预算：`MAX_DELETE_PATHS = 50`、`MAX_DELETE_PREVIEW_SCAN_ENTRIES = 5_000`、`MAX_DELETE_PREVIEW_TIME_MS = 5_000`、`MAX_DELETE_PREVIEW_SAMPLE_PATHS = 20`。协议层将精确机器执行路径（`resolvedTargets`）与展示用 `DestructiveActionPreview` 分离，同时在 `MachineToolArgsSchemas.delete_path` 中显式声明 `expectedTargets` 与 `expectedDigest` 防止 Zod 剥离。所有进入展示预览与 `sanitizeApprovalInputPreview` 的字符串均经控制字符与 BiDi 覆盖字符清洗、单条截断（256 字符）并限制总预览载荷字节数（<= 16 KiB）；当 `ExecutionApprovalCard` 存在 `destructivePreview` 时不再渲染原始 `tool.input`。
   - 批准窗口（最长 300s）防漂移策略按模式区分：
     - **Trash 模式（可恢复）**：允许截断预览并向用户明确标注“至少 N 个文件/字节（扫描已达上限）”的下界语义；执行时校验顶层 `expectedTargets`（`path` 与 `lstat` 类型）以阻断文件被替换为符号链接或目录的 TOCTOU 攻击（非截断目录在 300s 窗口内新增文件随目录整体移入可恢复废纸篓，属已知取舍）。
     - **永久删除模式（`permanent: true`，不可恢复）**：拒绝截断目录树的永久删除（返回 `VALIDATION_ERROR`，引导改用 OS Trash 或缩小目标目录）；非截断目标在预览时计算无状态内容清单 SHA-256 摘要（`expectedDigest`），在调用 `rm`/`unlink` 前即时复核，若 300s 审批窗口内目录内容发生任何变化则以 `EDIT_CONFLICT` 中止。
   - Web/桌面端 `ExecutionApprovalCard` 与 `AttentionApprovalCard` 展示结构化影响预览并区分 Trash 与高危永久删除视觉样式；Telegram `External Channel` 审批卡片直接复用已包含模式、计数、字节总量与截断标记的清洗后 `summary` 并隐藏 `Allow for thread`，不新增重复解析器，也不向外泄露本地样本路径（遵循 `ADR-0017`）。
4. **显式记录的残余风险与已知限制**：
   - `shell` 工具维持 `ADR-0004` 既有边界，不构建 `rm`/`rmdir`/`del`/脚本删除命令解析器；系统提示词明确引导 `Bot` 在 `Desktop Host` 上始终使用 `delete_path` 而非 `shell` 删除文件，但用户若主动为 `shell` 授予 `allow_for_session`，模型直接调用 `shell` 执行删除命令属于显式记录的残留风险。
   - `delete_path` 复用 `MachineCallCoordinator` 默认 125s 调用超时：对超大跨卷目录的 `shell.trashItem` 存在服务端先超时而本机继续移动的已知限制。
   - macOS 外置卷 `.Trashes` 与系统目录（如 `/Applications`、`/System`、`C:\Windows`）暂未硬编码拦截，依赖操作系统权限与交互审批兜底；旧版未刷新 Web/移动标签页在滚动升级期间可能因未知枚举 `file_delete` 丢弃审批帧直至刷新页面。
   - 仅支持应用内审批与系统原生废纸篓恢复，不构建应用内废纸篓浏览器；不引入新的 MySQL 表或 Drizzle 迁移。

## Considered Options

- **在 `Desktop Host` 维护有状态暂存映射表（`stage_delete` → `commit_delete(stageToken)`）**：被放弃；会把审批生命周期状态拆分至服务端与桌面端两处，需要重复维护 TTL、容量淘汰与断线重连清理；无状态 `expectedTargets` + 永久模式 `expectedDigest` 复核以极小代码量提供同等以上的安全保证。
- **解析 `shell` 命令字符串拦截 `rm -rf` 等删除指令**：被放弃；正则/词法拦截极易被 `python`/`node`/`find -delete`/变量展开绕过，且违反 `ADR-0004`“不做命令解析器”的约定。
- **在 `Cloud Sandbox` 同步实现 `delete_path` 与 `SandboxInstance.remove`**：被放弃；Issue #113 明确聚焦 `Desktop Host`，`Cloud Sandbox` 无交互审批与系统废纸篓，同步暴露会制造跨目标 `permanent` 语义分裂并放大跨 Bot 目录隔离面。
- **在 Telegram `ChannelApprovals` 中新增结构化 `destructivePreview` 解析与双份文案渲染**：被放弃；服务端 `summary` 已浓缩模式、计数、字节数与截断状态，复用单数据源更简洁且零样本路径外泄风险。
- **允许 Trash 模式 `file_delete` 使用 `allow_for_session`**：被放弃；批量删除属于高频误操作场景，即使移至废纸篓也应保持逐次预览确认，保持 `isSessionExemptibleApprovalCategory` 规则单一清晰。
- **在 `shell.trashItem` 失败时自动回退到 `fs.rm`**：被放弃；静默将可恢复操作降级为不可逆破坏违背核心安全承诺。
