# Electron 主进程独立 `Machine Bridge` 通道与跨端对话流内联执行审批

在 Phase 2 接入 `Desktop Host` 时，我们采用两条正交但同构于 WS-First 架构的边界决策：

1. **双通道进程解耦与快速失败机器桥**：Electron 渲染进程直接复用 `@bots/client-core` 与 `@bots/ui` 连接 `/ws`（与 Web 端零差异）；Electron 主进程独立维护一条到网关 `/ws/machine` 的 `Machine Bridge` 反向长连接，使关闭窗口驻留系统托盘时本机执行能力依然在线。连接以 `(userId, machineId)` 标识并分配单调递增的 `generation` 重连围栏与已结算 `callId` 幂等墓碑；单轮对话（Turn）起始时锁定目标，一旦执行中途桌面断线或关闭远程使用开关，立即中止本机子进程树并返回明确错误，绝不静默重试或中途漂移到 `Cloud Sandbox`。若极少数子进程通过 `setsid` 等方式脱离原进程组并持续占用标准输出管道（属操作系统级固有限制），强杀宽限期与硬截止兜底将主动销毁流句柄并结算调用，确保服务端与桌面端绝不永久挂起。
2. **无假性目录沙箱 + 跨端内联 `Execution Approval`**：`Desktop Host` 默认以本机系统用户主目录为起始目录，不设假性路径白名单（因 `shell` 工具无法靠工作目录实现文件系统隔离），而是由「单机远程使用总开关 + 按风险分级的 `Execution Approval`」保障受控边界。只读工具免批直通；`write_file`、`edit_file` 与一般 `shell` 在下发本机前挂起，复用用户 `/ws` 会话事件流与 `ChatRunSnapshot` 向所有在线端广播内联审批请求（支持允许本次、本 `Thread` 内豁免同类、拒绝与独立超时自动拒绝），确保用户在手机或网页端远程操控书房电脑时也能直接完成审批。
   - **后续修订（减摩擦边界）**：为避免安全边界之外的重复点击，① 不写任何 `shell` 命令白名单或参数解析器（`shell` 仍按安全边界统一审批），而是让 `allow_for_session` 豁免跨短时断网/休眠重连保留（仅在关闭远程开关、移除设备、显式拒绝、服务重启或空闲 TTL 到期时失效），不做跨会话永久免批持久化；② 多台 `Desktop Host` 在线时由 Agent 经 `Self-Configuration` 指定偏好或目标机器并在 Turn 起始前锁定，单轮内仍严禁漂移。
   - **后续修订（桌面端 `Remote-Only Mode` 边界）**：桌面端允许用户在登录前及账号设置中显式切换为 `Remote-Only Mode`（`remote_only`，默认 `desktop_host`），持久化于主进程本地状态并在发出会话凭据前落盘。处于 `remote_only` 时主进程完全不申请 `purpose: 'machine'` 票据、不连接 `/ws/machine`、不注册 `Desktop Host`；对已注册设备切换至 `remote_only` 时仅本地正常关闭 `/ws/machine`（1000）、向在途本地调用发出中止信号并异步关闭 `Browser Profile`，保留服务端历史离线设备记录（避免 `machines.remove` 触发 `4001` 登出或破坏 `preferredMachineId`），用户仍可在设置列表中显式移除。因 `/ws/machine` 关闭，依赖该通道的后台系统桌面通知（审批与例程异常提醒）在 `remote_only` 期间不触发，应用内 `/ws` 对话流与 `Attention Inbox` 正常可用。
   - **后续修订（Composer `/target` 单轮覆盖边界，#116）**：允许用户通过 `chat.send` 显式携带单轮 `turnOverrides.target`（`targetPreference` 与可选 `preferredMachineId`），在不修改持久化 `Bot` 配置的前提下覆盖当轮目标路由；`preferredMachineId` 省略时沿用该 Bot 已存偏好、传 `null` 时仅当轮清空偏好、传具体机器 ID 且 `targetPreference === 'prefer_desktop'` 时当轮严格锁定该机（离线或关闭远程使用时显式失败，不回退其他主机或 `Cloud Sandbox`；`auto` 模式下离线仍按既有语义回退 `Cloud Sandbox`）。服务端在校验 `preferredMachineId` 归属当前用户后仍于 Turn 起始前锁定目标，严格保留 `executionEnabled: false` 不可绕过及全部 `Execution Approval` 边界。

## Considered Options

- **在 Electron 内捆绑本地 Agent Runtime Sidecar（`ai-teacher-claw` 双轨模式）**：被放弃；`bots` 的推理与会话状态已统一收敛在云端（见 ADR-0001），桌面端仅需作为薄壳与纯粹的 `Execution Target` 宿主，省去本地 Sidecar 进程管理、双轨会话同步与大体积安装包负担。
- **整个 Electron 仅由主进程维护单条 WebSocket 并经 IPC 转发全部聊天流**：被放弃；这会迫使桌面端重写一套 IPC 版客户端传输层，破坏 `@bots/client-core` 跨端 100% 复用。
- **仅在桌面本机弹出系统原生模态框进行审批**：被放弃；当用户不在电脑屏幕前（例如用手机网页远程指令家里在线的电脑工作）时，本机模态框会导致任务无人点击而永久阻塞超时。
- **强制静态文件夹白名单沙箱**：被放弃；文件工具限制路径而 `shell` 命令仍可访问全盘会造成割裂的假安全感，开关控权配合副作用操作明确审批更诚实且符合真实桌面协作直觉。
