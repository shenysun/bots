# 可复用技能（Skill）的 DB 持久化与 Claude Agent SDK 原生加载

`Skill（技能）` 以数据库表 `bots_skills`（账号级真值）与 `bots_bot_skills`（Bot 多对多挂载）持久化，确保多实例无状态部署、`dev:memory` 对等以及未启用远端执行的纯对话 Bot 均可一致使用；每个 `Skill` 在 MVP 阶段限定为单文件 Markdown Playbook（`name`、`slug`、`description` + 正文，≤32 KB，严禁存密钥），不附带脚本目录，以免与云端大脑禁用宿主机 `Bash`/`Read`（`ADR-0001`）产生能力错觉。

运行时不再自造 `systemPrompt` 索引拼接或 `read_skill` MCP 工具，而是直接复用 `SessionLeaseManager` 既有的每会话隔离 `claudeConfigDir`：建/重建 Lease 时将当前 Bot 挂载的 Skill 按严格 kebab-case `slug` 与 YAML 安全转义序列化为 `<claudeConfigDir>/skills/<slug>/SKILL.md`，并以 `settingSources: ['user']`、`skills: mountedSlugs`（显式白名单）、`tools` 包含 `'Skill'` 与 `strictMcpConfig: true` 启动 SDK，由 Claude Code 原生 `Skill` 工具与 `skill_listing` 机制完成渐进披露与按需展开；`computeBotConfigFingerprint` 纳入已挂载 Skill 的 `(id, slug, updatedAt)`，复用现有 Lease 自动失效重建机制实现变更生效。

## Considered Options

- **自造 `read_skill` MCP 工具并在 `systemPrompt` 手动拼接已挂载 Skill 摘要索引**：被放弃；违背 `CODING_STANDARDS.md §5`（Thin Plumbing），重复造了 Claude Agent SDK 原生已提供的渐进披露与 `Skill` 工具。
- **使用 `settingSources: ['project']` 写入 `<cwd>/.claude/skills/<slug>/SKILL.md`**：被放弃；SDK 源码中 `['project']` 会从 `cwd` 向上遍历父目录查找祖先 `.claude/skills/`，存在意外继承宿主机父目录 Skill 的泄露风险；而 `['user']` 仅扫描 `CLAUDE_CONFIG_DIR/skills/`，天然隔离。
- **在 `options.skills` 传 `'all'` 而非 `mountedSlugs` 显式数组**：被放弃；若宿主机存在托管/策略 Skill，`'all'` 会将其一并放行，传入 `mountedSlugs` 显式白名单可确保仅暴露当前 Bot 挂载的 Skill。
- **将 `Skill` 直接存放在 `Cloud Sandbox` / `Desktop Host` 文件系统**：被放弃；违背 `ADR-0001` 脑手分离，云端大脑无法直接读取远端沙箱文件，且关闭 `executionEnabled` 的 Bot 无法使用。

## 后续修订：Composer `/skill` 单轮显式调用提示（#116）

当用户通过 Composer `/skill <slug>` 在 `chat.send` 携带 `turnOverrides.skillSlug` 时，服务端先校验该 `Skill` 已挂载至目标 `Bot`（或在 `Group` 中已挂载至所有被寻址的响应成员，未显式 `@mention` 时自动路由仅在已挂载成员内选择），随后仅在 `systemPrompt` 的 `# Runtime Context` 段内追加单行当轮提示，引导模型调用原生 `Skill` 工具加载该 `slug`（受限于 Claude Agent SDK 未提供 `forceSkill` 参数，属于引导而非强制调用契约）。该修订仍严禁拼接 `SKILL.md` 正文或全量技能索引，不新增自定义 `read_skill` 工具，且继续沿用 `mountedSlugs` 显式白名单与 `disableSkillShellExecution: true`。
