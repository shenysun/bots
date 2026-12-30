# Bots

全平台（Web、桌面端、移动端）共享的智能体产品领域语言。每个词条只定义业务与领域概念；技术选型、协议细节与架构权衡分别记录在规格书与 `docs/adr/` 中。

## Language

### 智能体与市场

**Bot**:
用户拥有并可通过自然语言持续演进的智能体实例，具备独立的人设指令、能力范围与执行目标偏好；系统为每位用户预置一个开箱即用的默认主 Bot。
_Avoid_: Agent, Assistant, 应用, 智能体配置表

**Bot Listing**:
创作者将某个 Bot 发布到市场后生成的只读快照模板；其他用户安装后会克隆为归属于自己的独立 Bot 实例，互不污染运行状态与对话数据。
_Avoid_: 共享 Bot 引用, 插件包

**Workspace Bundle（工作区配置包）**:
归属于用户、以确定性 YAML 文本导出的单个 `Bot` 或完整工作区声明式配置快照（包含 `Bot` 人设与能力、`Model Tier`、`Run Budget`、`Group`、`Skill`、`Routine` 定义及脱敏后的 `MCP Connector` 与 `Execution Secret` 声明），默认剥离凭据、密钥值与私有 `Thread` 记录，用于备份、Git 版本管理与跨部署迁移。
_Avoid_: 备份压缩包, 数据库导出, 同步镜像

**Model Tier（模型档位）**:
归属于 `Bot` 或在 `Routine` 上覆盖的粗粒度推理档位（`fast`、`balanced`、`deep`），由服务端配置映射为具体模型标识，未设置或未配置映射时回退至全局默认模型。
_Avoid_: 原始模型 ID, LLM 参数表单, 温度预设

**Self-Configuration（自配置）**:
用户在对话中用自然语言表达意图，由 Bot 自主创建或修改归属该用户的 Bot、管理 `Group` 以及管理外部连接器配置的核心交互范式。
_Avoid_: 表单配置, 后台管理面板

**User Memory（用户记忆）**:
账号级跨 Bot 共享的长期记忆，记录用户的个人偏好、工作背景、常用术语与沟通风格，所有 Bot 均可读取并在授权下沉淀。
_Avoid_: 全局提示词, 账号资料表

**Bot Memory（Bot 记忆）**:
归属于单个 Bot 的私有长期记忆，记录该 Bot 的专属上下文、项目约定与历史结论，不与其他 Bot 互相污染，并在重置或删除该 Bot 时一并清理。
_Avoid_: 会话日志, 公共知识库

**Skill（技能）**:
用户拥有、可按需挂载到多个 **Bot** 复用的标准化工作流指令手册（Playbook），用于沉淀可重复执行的步骤、触发场景与验收标准，与 **Bot** 人设及长期记忆职责正交。
_Avoid_: 提示词模板, 插件, 工具包

**Skill Workshop（技能工坊）**:
从已有 `Thread` 或 `Group` 的已落盘对话记录中提取并脱敏生成结构化 Markdown `Skill` 草稿的引导流程，支持用户在保存前审阅、编辑并一次挂载至一个或多个 `Bot`，不修改原对话历史。
_Avoid_: 草稿表, 技能生成器, 二次工作流格式

**MCP Connector（外部连接器）**:
用户账号下登记的远程 HTTP/SSE MCP 服务与加密凭据配置，按需挂载至特定 `Bot` 并在该 `Bot` 的 `Thread`、`Group` 或 `Routine` 运行时加载其工具，不默认注入账号下所有 `Bot` 的上下文。
_Avoid_: 全局插件, 本地 stdio MCP, 共享工具池

### 对话与交互

**Thread**:
用户与某个特定 Bot 之间的一条按时间排列的持久化对话流。
_Avoid_: Session, Chat, 房间

**Attachment（附件）**:
用户上传并绑定至 `Thread` 或 `Group` 消息的图片或文件资源，归属于上传用户，可供 Bot 在对话中直接识别或按需获取消费。
_Avoid_: 媒体, 素材, 临时文件

**Artifact（交互产物）**:
由 **Bot** 生成、归属于用户且保留修订历史的独立可渲染/可交互内容（如 HTML、Markdown、SVG、Mermaid），可在对话旁分屏预览，并可固定至侧边栏作为常驻视图（Space）持续刷新。
_Avoid_: 代码块预览, 独立小程序表, 临时文档

**Artifact State（产物状态）**:
与单个 `Artifact` 绑定、独立于版本修订历史持久化的有界 JSON 对象（UTF-8 上限 64 KB，最大嵌套深度 8），可由用户所在 `Space` UI 与用户账号下的 `Bot` 共同读取和增量合并更新。
_Avoid_: localStorage 缓存, 会话变量, 临时表单数据

**Share Link（只读分享链接）**:
由用户在界面显式确认后创建的、可撤销的匿名只读能力 URL，指向创建时刻冻结的单个 `html` `Artifact` 快照及其 `Artifact State`，不暴露用户会话、未来修改或私有记忆。
_Avoid_: 公开主页, 实时协同链接, 匿名编辑链接

**Artifact Gallery（产物库）**:
跨全部 `Thread` 与 `Group` 聚合用户所有 `Artifact` 的统一浏览、检索与筛选视图，提供按需客户端封面预览、直达 `Space` / `Share Link` / 来源会话的快捷入口，以及从居中查看器直接引用或批注并追问至对话输入框的能力。
_Avoid_: 作品集表, 缩略图服务, 批注管理后台

**Profile Drawer（名片抽屉）**:
对话界面旁可按需展开的极简状态抽屉，用于查看当前 Bot 的人设摘要、启用能力、已挂载 `MCP Connector` 与 `Skill` 状态、生效执行目标状态，以及管理账号下已登记 Desktop Host 的远程使用授权开关。
_Avoid_: 设置中心, 配置表单页

**Run Trace（运行轨迹）**:
附着于单轮 `Bot` 回复的可折叠执行过程视图，按序展示该轮次调用的工具步骤、生效 `Execution Target`（`Cloud Sandbox` 或 `Desktop Host`）、耗时与错误摘要，由既有 `Thread`/`Group` 对话记录与轻量轮次轨迹元数据派生，不另建独立审计表。
_Avoid_: 审计日志, 调试控制台, 完整快照历史

### 自动化与触发

**Routine（例程）**:
归属于用户、绑定至特定 `Bot`（1v1 `Thread`）或 `Group` 的自动化任务定义；在满足 `Trigger` 条件时自动唤醒目标对话执行指定指令，并在配额与 `Execution Approval` 边界内运行。
_Avoid_: 定时任务, Cron, Job, Workflow

**Routine Write Guard（例程写入保护）**:
归属于用户账号的默认开启安全开关，用于在后台 `Routine` 运行（含其 `Group` 接力与自动续跑回合）期间拦截对共享 `User Memory`、任意 `Bot` 人设指令（含重置与删除派生 Bot）的静默修改以及调高或清除 `Run Budget` 上限，强制通过 `Execution Approval` 显式放行，并抑制默认 `Bot` 例程回合后的静默 `User Memory` 自动提取。
_Avoid_: 细粒度记忆审批矩阵, 单例程写入开关, 只读模式配置表

**Run Budget（运行预算）**:
归属于 `Bot` 或在 `Routine` 上覆盖的单轮执行上限配置（包含最大工具调用步数 `maxSteps` 与最大估算费用 `maxSpendUsd`），未显式配置时回退至服务端按交互式对话与后台 `Routine` 区分的默认上限，用于防止多步自主推理失控消耗。
_Avoid_: 账号月度账单, 令牌计费表, 静态配额表单

**Loop Circuit Breaker（循环熔断器）**:
单轮执行中的确定性保护机制，在检测到同一执行通道内连续重复相同工具调用或连续工具执行报错达到阈值时自动暂停执行，经 `Execution Approval` 交由用户决定继续或中止。
_Avoid_: 提示词反思规则, 重试策略表, 意图拦截器

**Trigger（触发器）**:
唤醒 `Routine` 执行的触发条件，包含按时间触发的定时触发（一次性或周期）与按外部事件唤醒的 Webhook 触发。
_Avoid_: 定时器, 调度规则, 回调地址

**Attention Inbox（待处理收件箱）**:
跨所有 `Thread` 与 `Group` 聚合当前待用户处理的活跃 `Execution Approval`（以及既有待完成连接器配置提示）的实时视图，支持一键审批与跳转目标对话。
_Avoid_: 通知中心, 消息箱, 审批后台

**Activity Feed（动态流）**:
按时间倒序展示近期后台 `Routine` 执行结果、耗时、触发来源与截断错误摘要的有界历史视图，支持跳转目标对话与快捷重试。
_Avoid_: 审计日志, 执行流水表, 监控大盘

**Routine Digest（例程摘要）**:
按用户指定时间窗口从 `Activity Feed` 与活跃 `Attention Inbox` 实时派生的例程执行汇总（包含成功计数、关键输出摘要、失败与异常条目及待处理审批计数），支持在应用内按窗口查看并按用户配置定时投递至指定的本人私聊 `Channel Binding`。
_Avoid_: 日报表, 监控邮件, AI 总结报告

### 外部渠道

**External Channel（外部渠道）**:
用户在账号下接入的第三方消息平台入口（首期支持 Telegram 机器人），作为薄传输适配器将外部对话与 `Execution Approval` 映射至既有的 `Bot` 或 `Group`，不承载推理或独立会话状态。
_Avoid_: IM 插件, 第三方网关, 机器人账号

**Channel Binding（渠道绑定）**:
经一次性配对验证后建立的外部会话（私聊或群聊）与特定 `Bot`（1v1 `Thread`）或 `Group` 之间的映射关系，锁定有权触发对话与执行审批的外部拥有者身份；支持按绑定配置为只读入站模式（仅摄入消息至目标对话而不向外部渠道回发回复、审批卡片或 `Routine Digest`）以及按绑定钉选特定 `Desktop Host` 执行目标。
_Avoid_: 群映射, 会话桥接表, 外部会话

### 远端执行

**Execution Target（执行目标）**:
承载文件读写、命令运行等副作用操作的远端计算环境抽象，与云端推理职责严格分离。
_Avoid_: Runner, Worker, All-in-One 沙箱

**Cloud Sandbox（云端电脑）**:
按用户分配并跨对话持久保留工作区状态的云端隔离计算环境（空闲休眠、按需唤醒），是 Execution Target 的云端形态。
_Avoid_: 临时容器, 单会话沙箱, 单 Bot 沙箱

**Desktop Host（桌面宿主）**:
用户在线并授权远程调用的个人电脑，是 Execution Target 的本机形态。
_Avoid_: 本地服务端, 客户端节点

**Remote-Only Mode（仅远程模式）**:
桌面端显式开启的本地运行模式；在此模式下客户端仅通过 `/ws` 访问云端与其他在线 `Desktop Host`，不建立 `Machine Bridge`，不将本机注册为 `Desktop Host`，也不暴露本地执行能力。
_Avoid_: 云端模式, 只读客户端, 游客模式

**Quick Capture（快捷捕获）**:
在 `Desktop Host` 上通过全局快捷键或系统托盘唤起的轻量浮层输入框，用于在无需切换主窗口的情况下向默认或指定 `Bot` 快速发送文本、语音、剪贴板图片或屏幕截图。
_Avoid_: 迷你聊天窗, 全局弹窗, 快捷指令面板

**Browser Profile（浏览器档案）**:
归属某台执行宿主、跨对话持久化保留网页登录态与本地状态的独立浏览器环境，由该用户账号下所有 `Bot` 共享，与用户日常个人浏览器相互隔离。
_Avoid_: 浏览器插件, 无痕会话, Bot 私有缓存

**Human Handoff（人工接管）**:
当云端 `Bot` 在 `Cloud Sandbox` 执行过程中遇到登录墙、双重验证（2FA）、验证码（CAPTCHA）、反爬拦截墙或主观阻塞时，由 `Bot` 主动调用或由浏览器执行边界自动触发的有时限暂停，由用户通过实时浏览器视图手动完成操作后再交还 `Bot` 继续执行。
_Avoid_: 远程桌面, 人工审批表单, 永久挂起

**Machine Bridge（机器桥）**:
连接云端服务与在线 Desktop Host 的反向受控通道，使云端 Bot 能在授权边界内操作用户本机环境。
_Avoid_: 本地直连, 内网穿透

**Execution Secret（执行密钥）**:
归属于用户账号、静态加密存储的只写命名凭证，由用户在界面显式挂载至特定 `Bot` 并可限制生效 `Execution Target` 范围；`Bot` 仅可见已挂载密钥的名称与用途说明，真实值仅在单次远端 `shell` 执行边界作为临时进程环境变量注入，并在输出截断、幂等墓碑缓存与回传模型及 `Thread` 记录前完成脱敏替换。
_Avoid_: 明文环境变量表, 全局密钥池, 占位符宏替换

**Execution Approval（执行审批）**:
Bot 在执行高风险副作用操作（包括已授权远程使用的 `Desktop Host` 文件写入/破坏性删除/命令/浏览器操作、携带 `Execution Secret` 的 `Desktop Host` 命令及 `Tainted Turn` 下的 `Cloud Sandbox` 密钥命令、受保护的外部 MCP 工具调用、处于 `Tainted Turn` 时的受控副作用调用、开启 `Routine Write Guard` 时的后台 `Routine` 记忆/人设或预算提权写入，以及触及 `Run Budget` 步数上限或 `Loop Circuit Breaker` 阈值时的续跑确认）前，通过多端对话流、Attention Inbox 与已绑定外部渠道向用户发起明确授权确认的受控关卡。
_Avoid_: 系统原生模态弹窗, 权限设置表单, 静态目录白名单

**Destructive Action Preview（破坏性操作预览）**:
在 `Desktop Host` 执行破坏性文件删除（`delete_path`）前由本机只读扫描生成的有界影响预览，向用户展示删除模式（移至系统废纸篓/回收站或永久删除）、受影响路径、文件/目录/符号链接计数、字节总量与截断状态，供跨端 `Execution Approval` 卡片决策。
_Avoid_: 删除日志, 回收站浏览器, 命令解析预览

**Tainted Turn（受污染轮次）**:
在单轮执行期间已摄入不可信外部内容（Webhook `Trigger` 载荷、网页检索与抓取、浏览器页面内容或外部 `MCP Connector` 返回）的运行轮次；进入受污染状态后，该轮次（含同一运行内的 `Group` 接力与自动续跑）临时绕过会话级免审批豁免并收紧外部连接器自动放行，强制经单次 `Execution Approval` 确认，直至用户发起新的可信对话轮次。
_Avoid_: 污染标签表, 线程永久锁定, 内容过滤器

**callId**:
服务端每次向 Desktop Host 下发单次工具执行请求时分配的全局唯一调用标识，贯穿派发、取消、结果回传与幂等去重全生命周期。
_Avoid_: requestId, taskId

**Tombstone（幂等墓碑）**:
Desktop Host 在工具调用结算后按有限容量、字节预算与存活时间保留的已结算结果摘要，用于在短时重复下发同一 `callId` 时直接回放原结果而不重复执行副作用。
_Avoid_: 持久化任务队列, 全局执行日志

**Connection Generation（连接世代围栏）**:
服务端在每次 `/ws/machine` 握手确认时为 `(userId, machineId)` 分配的单调递增世代编号，用于隔离过期或被顶替旧连接的延迟回包与在途调用。
_Avoid_: sessionId, 心跳版本号
