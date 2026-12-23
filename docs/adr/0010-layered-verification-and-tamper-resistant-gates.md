# 分层验证体系、单一编排入口与防篡改验证门禁

为了在持续委派编码 Agent 开发的同时保证产品行为与并发协议不退化，本仓库建立三层互补的验证体系：产品端到端验证层（独立 workspace 包 `@bots/e2e`，位于 `tests/`，统一用 Playwright 驱动真实 `apps/web`、`apps/desktop` 与 `apps/server`）、不变量与形式化层（在既有包 Vitest 套件中引入 `fast-check` 属性测试、提供轻量差分比对工具，并在 `tests/models/` 以 TLA+/TLC 检查高风险并发协议的正反例与源码锚点）、以及评审与提交门禁层（根目录 `REVIEW.md`、diff 触发可靠性清单与支持 `off` / `observe` / `enforce` 三档的验证门禁）。产品验证的唯一编排入口固定为 `.agents/skills/verify/SKILL.md`（并软链至 `.claude/skills/verify`），仅负责按 diff 与交付阶段选择范围、排定执行顺序、归因失败与统一报告口径，所有启动、预检、隔离、证据保护与清理执行能力收敛在 `tests/`，严禁另建第二套验收驱动或 `verify-*` 脚本体系。

默认非 `@live` 固定回归采用「从当前工作区独立拉起真实 `apps/server`（内存仓 + 专用隔离端口）+ 通过 `BuildServerOptions.inferenceRunner` 注入确定性 `InferenceRunner` + `MemorySandboxDriver`」的受控边界，借助 `run-turn.ts` 既有的真实 `computerTools` / `artifactTools` / `selfConfigTools` 分发器跑通完整 HTTP、`/ws`、`/ws/machine`、`ApprovalCoordinator`、`Machine Bridge` 与双端 UI 链路；真实 Claude Agent SDK 与外部模型/持久化链路仅在显式开关（如 `E2E_LIVE=1`）下执行，未开启时记为 `skipped`、绝不计为真实链路通过。`apps/desktop` 通过 `BOTS_USER_DATA_DIR` 在 `requestSingleInstanceLock()` 之前隔离一次性 `userData`，`apps/server` 的只读 `GET /healthz` 暴露非敏感运行元信息供 `doctor` 与 Playwright `globalSetup` 共用同一份只读预检；运行证据统一写入 gitignored `tests/artifacts/<run-id>/`，关闭 raw trace / HAR / video 并由统一凭据守卫扫描防泄漏。

为保证评判者不被待审变更篡改，diff 触发可靠性清单与审查规则始终从 `origin/main`（base 分支）读取，绝不信任待审分支修改后的规则文件；验证门禁默认以 `observe` 模式上线并记录 `Verified-By` 提交标记，切入 `enforce` 后保留显式说明豁免与同一会话连续拦截 2 次后放行的防死锁机制，同时在编排契约中规定单失败项最多连续 3 轮自动修复即升级人工，禁止用放宽断言、加固定延时或无理由重试掩盖 flaky 用例。

## Considered Options

- **默认非 `@live` E2E 通过本机 Anthropic Messages SSE Loopback 服务驱动真实 `ClaudeSdkInferenceRunner`**：被放弃作为默认回归边界；虽然可连同 Claude Agent SDK 子进程与 MCP 传输一并测试，但强依赖本机与 CI 可启动外部 CLI 子进程且单轮耗时高、稳定性差。鉴于 `run-turn.ts` 已将真实工具分发器传入 `InferenceRunRequest`，注入确定性 `InferenceRunner` 已覆盖 `bots` 自身全部真实协议、编排、审批与双端 UI 链路，真实 SDK 链路通过显式 `E2E_LIVE=1` 的 `@live` 用例验证。
- **使用纯 TypeScript 有界状态空间 BFS 检查器替代 TLA+/TLC**：被放弃；虽然省去 JDK 17 安装，但缺乏 TLA+ 对并发交错与时序活性（liveness）的表达力与反例诊断质量。CI 通过 `actions/setup-java@v4` 零痛点运行 `pnpm test:models`，本机通过配套脚本与 SHA-256 校验安装 `tla2tools.jar`，缺失环境时明确报错退出非零而非静默跳过。
- **将验证门禁直接以 `enforce` 模式上线或把 E2E 套件并入 `pnpm check`**：被放弃；初期直接硬阻断会因误报打断日常开发并诱发绕过习惯，默认 `observe` 收集实测数据后再按需切 `enforce` 更稳妥；将 Playwright 塞入 `pnpm check` 会破坏 pre-commit 与单测秒级反馈，因此 `@bots/e2e` 与 `pnpm check` 解耦，在 CI 拆为独立 job 执行。
- **允许每个功能模块或 Spec 各自维护独立的 `verify-*` 验收 skill 与驱动脚本**：被放弃；多套驱动会迅速在账号、端口归属、隔离目录与证据脱敏上漂移并产生假绿，收口到单一 `verify` 编排入口与统一 `tests/kit/` 才能维持长期可维护性。
