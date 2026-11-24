# 业务通信全量收敛于单一多路复用 WebSocket 网关（WS-First）

客户端（Web、桌面端、移动端）与服务端之间的全部业务交互——包括 Bot 与 Thread 的读写查询、对话流式输出与中途取消、自配置变更的跨端实时广播，以及未来 `Machine Bridge` 的反向工具调用与在线状态同步——统一承载于单条类型化多路复用 WebSocket 长连接（`req` / `res` / `event` 帧 + `seq` 游标断线补齐），不再单独维护业务 REST CRUD 或 SSE 通道。HTTP 仅保留在基础设施边界：账号鉴权与签发一次性短效 WS 票据（`/api/auth/*`，规避浏览器 WebSocket 无法携带自定义请求头及无法写入 `HttpOnly` Cookie 的限制）、容器健康检查（`/healthz`），以及未来的大体积二进制文件流传输（避免单连接队头阻塞）。
