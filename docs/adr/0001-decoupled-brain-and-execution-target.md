# 云端推理与远端执行目标解耦（告别沙箱 All-in-One）

我们将 `@anthropic-ai/claude-agent-sdk` 运行在多租户通用云服务中作为纯推理与编排层（Brain），显式禁用其宿主本地文件与命令工具，改为通过进程内 MCP 将所有副作用工具统一路由至远端 `Execution Target`（按用户分配并自动休眠/唤醒的 E2B `Cloud Sandbox`，或经 `Machine Bridge` 接入的在线 `Desktop Host`）。这样既复用了 Claude Agent SDK 成熟的上下文压缩与缓存机制，又避免了在每个沙箱实例内捆绑重型推理运行时，使多个 Bot 能共享同一台个人云端电脑并无缝切换到用户本机。

## Considered Options

- **沙箱内 All-in-One（`ai-teacher-claw` 旧模式）**：在每个 E2B 沙箱内运行完整 Agent Runtime 与 SDK CLI。被放弃，因为沙箱镜像臃肿、冷启动与常驻成本高，且切换本机执行时仍需跨跳代理。
- **在 E2B 内额外维护自研 WebSocket 守护进程**：被放弃；Brain 上云后，`Cloud Sandbox` 侧直接通过 E2B 官方 SDK 实现 `Execution Target` 接口即可，无需维护自定义沙箱守护进程。
