# 多模态附件 HTTP 流式接入、零解析短签交接与 Transcript 去 Base64 化

遵循 `ADR-0002` 的通信边界，`Attachment（附件）` 的二进制上传与访问走服务端 HTTP 流式接口（`POST /api/attachments` 与登录态 `GET /api/attachments/:id`），底层通过统一 `AttachmentStorage` 端口支持 S3 兼容对象存储（统一覆盖 AWS S3、阿里云 OSS、R2、MinIO）、本地磁盘与 `dev:memory` 内存三驱动，业务 WebSocket 仅同步轻量 `AttachmentDto` 元信息。

向 Bot 交接附件时坚持「零服务端文件解析、零新增附件 MCP 工具」：服务端在发给 Agent 的消息中统一附带全部附件的元信息与短效签名下载 URL（供无浏览器 Cookie 的远端 `Cloud Sandbox` / `Desktop Host` 直接通过现有 `shell` 工具拉取消费），**仅对图片额外附带模型原生 `image` 视觉块**（超模型视觉上限时服务端按需缩放/压缩送入模型，原图完整保留在对象存储）以实现零工具往返的“发图即看”。同时，写入 `BotsSessionStore` 时剥离大体积 `image` base64 仅留轻量引用，避免 MySQL 历史记录与 WS 投影膨胀；群聊场景下 `group-router` 仅看文字与附件清单，仅本轮选中的回复与接力 Bot 接收图片视觉块。

## Considered Options

- **服务端自建 PDF / Office / CSV 解析器与专用附件 MCP 工具**：被放弃；解析器重资产且维护成本高，而 Agent 自身已具备完整的 `Execution Target` 工具链，把访问入口交还给 Agent 自主消费更薄且能力上限更高。
- **发送前自动将附件同步落盘到 `Execution Target` 工作区**：被放弃；需要给 `ExecutionTarget` 与 `Machine Bridge` 扩展二进制写入原语并处理 `Desktop Host` 写盘审批与离线降级，当前以短效签名 URL 交接即可覆盖主流场景且对执行层零侵入。
- **连图片也只给 URL，由 Agent 下载后再靠工具看图**：被放弃；大模型无法直接访问 URL，`computer.read_file` 仅返回纯文本，走“唤醒沙箱 → 下载 → 读图”会增加多轮工具调用延迟，且未开启执行环境的纯对话 Bot 将完全无法看图。
- **OSS/S3 桶设为公开读（省去短效签名）**：被放弃；用户上传的截图与文档属私有数据，公开桶 URL 一旦外泄无法靠权限撤销，而私有桶 + 短效签名 URL 实现仅需极薄封装即可兼顾隔离与沙箱免 Cookie 拉取。
- **将 `image` base64 原样持久化进 `BotsSessionStore`**：被放弃；单张大图即可使 MySQL 单行 JSON 膨胀数 MB 并拖慢历史消息投影与跨端同步。
