# 例程（Routine）DB 抢占调度、主对话流执行与无绕过审批边界

`Routine（例程）` 与 `Trigger（触发器）` 统一承载定时（周期 cron + 一次性 `once`，固化 IANA 时区）与通用 HTTP Webhook 两类自动唤醒机制。调度层采用服务端进程内轻量扫描 + MySQL 条件抢占更新（基于 `next_run_at <= now` 原子推进，兼容多实例部署与 `dev:memory` 模式），不引入 Redis/BullMQ 等外部队列基础设施；服务离线错过的周期触发直接跳过并推进至下一次未来触发时间，一次性 `once` 仅在 10 分钟宽限窗口内补跑，超时记 `missed` 并停用。

所有 `Routine` 均直接落入目标 `Bot`（1v1 `Thread`）或 `Group` 的主对话流执行（`Group` 复用既有 `@mention` 与自动路由），写入带 `Routine` 来源标识的系统触发消息；Webhook 请求体做 64 KB 接入限流与 16 KB 零解析裁剪注入，密钥仅存 SHA-256 hash 并在创建/轮换时一次性展示。遇到目标会话正忙时，绝不抢占用户待发消息槽，采用最多 2 分钟的有界短退避重试（Webhook 鉴权通过后立即返回 `202 Accepted` 异步派发），超时记 `skipped_busy`。无人值守期间触发的副作用工具调用严格复用既有内联 `Execution Approval`，不设免审批白名单或独立权限模型；创建与修改全部通过自然语言 `Self-Configuration` 完成，UI 仅提供轻量只读总览、快捷开关、`Run Now`、密钥轮换与确认删除。

## Considered Options

- **引入 Redis / BullMQ 或独立调度微服务**：被放弃；Bots 支持零依赖 `dev:memory` 与单 MySQL 部署，DB 条件抢占更新已满足定时精度与多实例互斥需求，无需扩大运维面。
- **为每次 `Routine` 运行开辟独立隔离会话**：被放弃；虽可避免拉长主 `Thread` 历史，但割裂了对话连续性，用户无法顺着结果直接追问，且被迫新增第二套 transcript 投影与查看器。
- **为 `Routine` 增设无人值守免审批白名单或自动拒绝策略**：被放弃；违背 `ADR-0004` 与 `CODING_STANDARDS.md §5` 的安全信任边界；需要全自动免审批执行的例程应直接使用隔离的 `Cloud Sandbox`。
- **服务端按第三方平台（GitHub / Sentry / Linear）编写专用 Webhook 解析器**：被放弃；违背 `Agent-First` 零解析原则，维护成本高且扩展性差，直接将限长后的原始 Payload 交由 `Bot` 消费更薄更通用。
- **将 Webhook 触发密钥加密后支持 UI 反复回显明文**：被放弃；增加密钥读取暴露面，采用与 `auth_sessions` 一致的 hash 存储 + 一键 Rotate 即可兼顾安全与易用性。
