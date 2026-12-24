# Desktop Quick Capture 副窗口复用、`webContents` 身份绑定捕获 IPC 与凭据变更广播

为 `apps/desktop` 增加全局快捷键唤起的 `Quick Capture` 浮层时，我们在现有 `ADR-0002`、`ADR-0004` 与 `ADR-0010` 边界内做三项不可逆的客户端边界决策：

1. **懒创建副窗口复用同一可信渲染页与独立 `BotsClient`**：`Quick Capture` 浮层通过 `dist/renderer/index.html#quick-capture` 在独立的无边框 `BrowserWindow` 中懒创建（仅在首次唤起时创建，保持启动时 `mainWindow` 为 `firstWindow()`），并复用 `@bots/client-core` 的 `createBotsClient()` 直连 `/ws` 与 HTTP 接口。服务端 `WsConnectionRegistry` 已按 `(userId, sessionId)` 维护多连接集合并扇出广播，无需在主进程新增聊天 IPC 代理层或改动服务端消息路由。
2. **捕获 IPC 按 `webContents` 实例身份隔离，跨进程载荷遵守 `@bots/protocol` Zod 契约**：`session.defaultSession` 的权限处理器继续拒绝一切 `clipboard-read` 与 `display-capture` 渲染进程权限请求。剪贴板图片读取、屏幕捕获、隐藏浮层与 blur 抑制状态等新增 IPC 仅在主进程通过 Zod schema 校验载荷，并严格绑定到 `Quick Capture` 副窗口的 `webContents.id` 身份（拒绝主窗口、其他可信页面、子框架及已销毁窗口），同时 `GET_RUNTIME_INFO` 不再对副窗口消费一次性 `pendingNavigateSessionId`。
3. **无敏感数据的凭据变更广播与隐藏即止录音边界**：主进程在 `DesktopCredentialStore` 写入或清空 token 时向全部存活窗口广播不含 token 的状态变更通知，使保留的隐藏副窗口在主窗口登录后下次唤起即可恢复认证。所有隐藏路径（`Escape`、全局快捷键切换、发送确认后自动隐藏）统一通知渲染进程立即中止 `useVoiceInput` 录音与转写，防止不可见窗口继续占用麦克风。

## Considered Options

- **由主进程代理全部聊天消息与附件上传（不创建副窗口 `BotsClient`）**：被放弃；`chat.send` 仅支持 WebSocket RPC，主进程代理需要复制会话状态或经由主窗口转发，在主窗口关闭或销毁时失效，且违背 `ADR-0004`。
- **放宽 `permissions.ts` 允许渲染进程直接申请 `clipboard-read` 与 `display-capture`**：被放弃；权限处理器作用域为整个 `session.defaultSession`，放宽会同时向主窗口及任意同源帧暴露敏感捕获能力，最小权限边界更差。
- **在 `Quick Capture` 隐藏后允许麦克风在后台持续录音**：被放弃；隐藏窗口无可见录音指示，用户极易在不知情下持续采集环境音频；若未来需要后台录音，须先设计常驻系统状态指示。
