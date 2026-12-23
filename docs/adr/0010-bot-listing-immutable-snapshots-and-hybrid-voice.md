# Bot Listing 不可变脱敏快照、原子克隆与混合语音（HTTP STT + 端侧 TTS）

`Bot Listing` 在数据库表 `bots_bot_listings`（遵循 `ADR-0003`）中以**不可变只读快照**持久化，与源 `Bot` 彻底解耦（不建立外键级联，仅保留可空 `sourceBotId` 溯源），避免创作者后续编辑或删除源 `Bot` 污染已发布模板。发布前由服务端 `listings.preview` 返回与实际落库完全一致的脱敏快照供用户预览确认，发布时由服务端快照构建器强制剥离全部私有状态与凭据——包括 `User Memory`、`Bot Memory`、`memoryNotes`、`preferredMachineId`、`sdkSessionId`、历史对话记录，以及外部连接器的加密请求头、OAuth 状态、URL 认证信息/查询参数/内网私有地址——仅保留脱敏后的能力开关、人设指令、捆绑 `Skill` 模板正文与连接器声明元数据（`name`、`slug`、`transport`、`authType` 与脱敏公网 `origin+pathname`）。发布（`listings.publish`）在 MySQL 事务内对创作者 `bots_users` 行加 `FOR UPDATE` 锁以原子校验每用户 50 条发布上限；发布与下架均属于跨用户信任边界（`CODING_STANDARDS.md §5`），仅通过显式 UI 预览确认与 WS RPC 执行，不开放给模型自配置 MCP 工具；下架（`listings.unpublish`）直接物理删除快照行以消除误发敏感信息滞留，且不影响已克隆的独立 `Bot`。

安装（`listings.install`）在仓储层通过单一事务完成：在 MySQL 下对安装者 `bots_users` 行加 `FOR UPDATE` 锁（与 `MysqlSkillStore` 保持同一并发原语），原子校验 `MAX_SKILLS_PER_USER` / `MAX_SKILLS_PER_BOT` 配额、为重名 `Skill` 生成不冲突且严格满足 `SKILL_SLUG_MAX_LENGTH`（63 字符）的 kebab-case 后缀（保证克隆后技能与已有技能互不污染）、插入新的派生 `Bot`（`isDefault: false`）与克隆 `Skill` 挂载关系，严格遵守 `State-before-Broadcast`（`CODING_STANDARDS.md §1`）先落库再广播 `bots.created` 与 `skills.updated`。外部连接器声明绝不自动静默挂载，仅作为只读引导提示跳转既有连接器配置入口交由用户自行配置凭据。

语音输入（STT）采用**混合策略**：遵循 `ADR-0002` 二进制媒体边界，服务端提供鉴权 HTTP `POST /api/voice/transcribe`（10 MiB 路由级流式上限、音频 MIME 白名单、每用户并发 1 + 滑动窗口限流），对接可选的 OpenAI 兼容 `/audio/transcriptions` 适配器（支持公有云 `apiKey` 或自建 `baseUrl` 无密钥本地服务），并在 `connection.ready` 帧下发 `voiceSttEnabled` 能力位；客户端强制单次录音最长 120 秒自动停止，并在切换会话或卸载时立即中止录音、上传与过时回调。Electron 桌面端放行权限仅限于主框架可信渲染页（`isTrustedRendererUrl`）的纯音频（`mediaTypes` 仅 `['audio']`）请求，并在 macOS 打包配置声明 `NSMicrophoneUsageDescription`。当服务端未配置 STT 凭据时，浏览器端自动回退至原生 `SpeechRecognition`（不向 Electron 暴露必定报 `network` 错的 Web Speech 入口），未满足任一条件时自动隐藏麦克风按钮；转写结果默认追加至输入框草稿而非自动发送。语音朗读（TTS）采用端侧原生 `window.speechSynthesis`，在既有 `markdown-it` 渲染模块旁提供纯文本提取，零后端依赖、Web 与 Electron 离线可用。

## Considered Options

- **仅使用浏览器原生 `SpeechRecognition` 实现 STT（零后端）**：被放弃；Electron 内置 Chromium 缺少 Google 语音服务密钥，调用 `webkitSpeechRecognition` 会稳定触发 `network` 错误，且 Firefox 与无外网环境均不可用；引入极薄的 HTTP 转写代理即可同时覆盖桌面端与可控供应商，同时保留浏览器零配置回退。
- **通过 WebSocket 帧传输录音二进制音频**：被放弃；违背 `ADR-0002`，单条多路复用 WS 连接承载大体积音频易引发队头阻塞且受 `CLIENT_WS_MAX_PAYLOAD_BYTES` 限制，沿用 `/api/attachments` 同款 HTTP multipart + `PlatformBridge` 鉴权更一致。
- **发布 `Bot Listing` 时保留软删除行（`unpublishedAt`）供审计统计**：被放弃；`Bot Listing` 面向全站用户可见，一旦创作者误将私密提示词或片段发布，软删除仍会在库中滞留敏感原文；因克隆出的 `Bot` 与 `Skill` 完全独立无外键依赖，下架直接物理删除快照行更安全。
- **开放 `publish_bot_listing` / `install_bot_listing` 给 Agent 自配置 MCP 工具**：被放弃；MCP 工具的 `userConfirmed: true` 仅由模型自述，不构成受信任的确定性审批边界，跨用户公开分享提示词与技能属于高风险隐私边界，遵循 `CODING_STANDARDS.md §5` 保留在 UI 显式预览确认流程中。
- **安装 `Bot Listing` 时自动复用或覆盖用户同名 `Skill`，或自动挂载声明的连接器**：被放弃；复用同名 `Skill` 会导致克隆 Bot 与原有 Bot 互相污染，违背 `GLOSSARY.md` 隔离定义；静默挂载第三方声明的 MCP 连接器存在越权与凭据混淆风险。
