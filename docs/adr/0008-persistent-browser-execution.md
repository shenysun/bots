# 独立持久 `Browser Profile`、`playwright-core` 四工具端口与读写二分 `browser_action` 审批边界

在为 `Execution Target`（同时覆盖 `Desktop Host` 与 `Cloud Sandbox`）引入持久化浏览器执行能力时，我们采用四条与 `ADR-0001`、`ADR-0004` 及 `CODING_STANDARDS.md §5` 同构的核心边界决策：

1. **统一 `ExecutionTarget` 端口下的四工具极简面**：在现有 `computer` MCP 服务器与 `ExecutionTarget` 端口上新增 4 个粗粒度浏览器工具——`browser_navigate`、`browser_snapshot`、`browser_screenshot`、`browser_act`（结构化 DOM/ARIA 动作：`click` / `fill` / `type` / `press` / `select` / `hover` / `scroll` / `wait`），底层统一使用纯 JS 的 `playwright-core` 与 Playwright 原生 `ariaSnapshot()`。`browser_screenshot` 返回压缩 JPEG 并经 MCP `image` 内容块直出给多模态模型，持久化时由既有 `BotsSessionStore` 自动剥离 base64。首期刻意不开放任意 JS `evaluate` 与文件上传 `upload`，以降低间接 Prompt Injection 窃取 Cookie/Token 的风险。
2. **账号/宿主机级共享独立 `Browser Profile` 与按 `Thread` 隔离 Tab**：
   - `Desktop Host` 通过 `playwright-core` 启动用户本机已安装的 Chrome/Edge（按 `chrome` → `msedge` → 环境变量路径探测），使用独立持久化目录（`<userData>/browser-profile`）且默认**可见窗口（headed）**；既彻底避开 Chrome 136+ 禁止默认用户目录调试与 SQLite 锁冲突，又天然提供人工登录、2FA 与验证码的可见接管能力（系统提示词严禁 Bot 向用户索要明文密码）。
   - `Cloud Sandbox` 通过预装 Chromium 与 `playwright-core` 的自定义 E2B 模板，在沙箱内运行轻量常驻浏览器 daemon 并持久化至 `/home/user/.bots-browser`（无头模式，支撑免登录/带 Token 页面及无人值守 `Routine`；云端 Live View 远程人工接管登录留作独立后续 Spec）。
   - 单宿主共享同一 `Browser Profile`（用户登录一次，账号下所有 `Bot` 复用），多 `Thread` 并发时按 `Thread` 隔离默认 Tab、动作串行排队、单宿主上限 10 个 Tab；`Desktop Host` 采用懒启动 + 15 分钟空闲回收 + `CODING_STANDARDS.md §2` 两阶段 `releasing` 优雅关闭，且在用户手动关窗后下次调用自动以同一 `Browser Profile` 重建恢复。
3. **读写二分 `browser_action` 审批边界（无启发式分类器）**：`browser_navigate`（仅放行 `http:` / `https:`，阻断 `file://` / `chrome://` / `javascript:` / `data:`，`Desktop Host` 允许访问 `localhost` 与局域网）、`browser_snapshot` 与 `browser_screenshot` 免审批直通；所有 `browser_act` 页面交互动作在 `Desktop Host` 上统一归入新审批类别 `browser_action`，复用既有跨端内联 `Execution Approval`（支持同 `Thread` + `Desktop Host` 30 分钟空闲 `allow_for_session` 豁免），在 `Cloud Sandbox` 上沿用沙箱免批语义。UI 仅在现有审批卡片补齐 `browser_action` 标签与可读摘要，不新增浏览器配置或 Profile 管理表单。

## Considered Options

- **开发 Chrome 扩展接管用户日常 Chrome 标签页组（Meta Muse 路线）**：被放弃；虽可直接复用日常 Chrome 登录态，但需额外维护扩展代码、应用商店分发/安装门槛以及扩展与 `Desktop Host` 跨进程桥接，违背零配置与薄壳原则。
- **直接通过 `Machine Bridge` 代理微软官方 `@playwright/mcp`**：被放弃；其默认暴露 20+ 工具会显著膨胀 `alwaysLoad` 上下文 token，且难以在服务端不写工具名白名单的情况下与 `Execution Approval` 风险分类对齐，仍需自建 `/ws/machine` 透传与持久化生命周期管理。
- **零协议改动，仅靠 `shell` 调用 `agent-browser` / Playwright CLI**：被放弃；会导致所有只读浏览操作都被迫触发 `shell` 审批（或放宽整轮 `shell` 豁免），无法通过工具返回原生多模态截图，且要求桌面端用户自行安装外部 CLI 环境。
- **使用 Electron 内置 `BrowserWindow` 承载浏览**：被放弃；无法复用到无 Electron 的 Linux `Cloud Sandbox`（被迫维护两套浏览器驱动），且 Google OAuth 等站点常拦截 Electron 内核登录。
- **用规则引擎区分“高危点击”与“普通点击”**：被放弃；违背 `CODING_STANDARDS.md §5`，网页按钮语义高度依赖上下文，静态启发式分类既脆弱又易被绕过，统一归入 `browser_action` 配合 `allow_for_session` 豁免更诚实且可控。
