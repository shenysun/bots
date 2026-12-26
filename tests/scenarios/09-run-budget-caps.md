# Scenario S9: Per-Run `Run Budget` Caps & `Loop Circuit Breaker`

- **Fixed spec**: `tests/specs/web-run-budget.spec.ts`
- **Playwright project**: `web`

## 1. Sub-features

- **`S9-1` Bot & Routine `Run Budget` configuration via `Self-Configuration` + read-only badges**: Configure `maxSteps` and `maxSpendUsd` on a `Bot` (`update_self_bot`) and `Routine` (`create_routine`) and verify read-only pills in `Profile Drawer` (`capability-max-steps`, `capability-max-spend`) and `RoutinesDrawer` (`routine-max-steps-*`, `routine-max-spend-*`) with no manual edit inputs.
- **`S9-2` Step-cap pause, Continue (`allow_once`) & Stop (`deny`) across Attention Inbox and inline `ExecutionApprovalCard`**: Trigger a step-cap pause through the real `RunBudgetGuard` + `ApprovalCoordinator` + `SessionOrchestrator` pipeline, verify `运行预算` category and non-exemptible actions (`继续执行` / `停止运行`, zero `本会话均允许`) in both `ActivityDrawer` and inline `ExecutionApprovalCard`, click `继续执行` to grant an additional step window, and click `停止运行` to halt cleanly.
- **`S9-3` `RunTraceCard` budget-stop persistence across reload (including zero-tool spend stop)**: Trigger a zero-tool-call spend-cap stop (`spend_cap`) and reload the page to verify both the step-cap and zero-tool spend-cap `RunTraceCard` banners persist from the `turn-traces` sidecar.
- **`S9-4` `Routine` `budget_stopped` (`预算熔断`) in `Activity Feed` with Jump-to-Session and Retry**: Trigger a budgeted `Routine` spend stop, verify `预算熔断` in `RoutinesDrawer` and `ActivityDrawer`, jump from another `Thread` back to the bound `Thread`, click `重试` (`activity-retry-*`) to dispatch a fresh run, and verify reload persistence.

## 2. User-POV Entrypoints

- Web `Thread` composer (`chat-input`, `chat-send-btn`) driving `Self-Configuration` (`update_self_bot`, `create_routine`) and multi-step tool execution.
- `Profile Drawer` (`open-profile-drawer-btn` → `profile-drawer` → `capability-max-steps`, `capability-max-spend`).
- `RoutinesDrawer` (`open-routines-drawer-btn` → `routines-drawer` → `routine-max-steps-*`, `routine-max-spend-*`, `routine-run-now-*`, `routine-status-*`).
- Inline `ExecutionApprovalCard` (`execution-approval-card`, `approval-allow-once`, `approval-deny`) and `ActivityDrawer` Attention Inbox (`open-activity-drawer-btn` → `activity-drawer` → `attention-card-*`, `attention-allow-once-*`, `attention-deny-*`).
- `RunTraceCard` (`run-trace-card`, `run-trace-toggle`, `run-trace-budget-stop`).
- `Activity Feed` (`activity-card-*`, `activity-status-*`, `activity-jump-*`, `activity-retry-*`).

## 3. Playwright Driving Steps

### Preconditions

- Built workspace (`pnpm build`) and `doctor` preflight `READY`.
- `ScriptedInferenceRunner` delegates `[e2e:budget-*]` directives to `tests/kit/scripted-budget.ts`, invoking the real `request.selfConfigTools` and `request.runBudgetGuard` (`beforeToolUse`, `recordToolSuccess`, `recordToolFailure`, `latchBudgetStop`).

### Steps & Observable Outcomes

1. **`S9-1` & `S9-2` Bot caps + step-cap Continue & Stop (`tests/specs/web-run-budget.spec.ts`)**:
   - Register a fresh Web account and send `[e2e:budget-config-bot] 2 | 0.25`.
   - Open `profile-drawer` and confirm read-only pills `步数上限：2 步` and `费用上限：$0.25` with zero form inputs.
   - Send `[e2e:budget-steps] 5` and observe both `execution-approval-card` and `attention-card-*` displaying `运行预算`, `2/2`, `继续执行`, `停止运行`, and zero session-exemption buttons.
   - Click `attention-allow-once-*` (`继续执行`) to grant `+2` steps, observe the second pause at `4/4`, then click `approval-deny` (`停止运行`) to halt cleanly with `run-trace-budget-stop` (`达到步数上限`, `4 / 4 步`).
2. **`S9-3` Zero-tool spend-cap stop & reload persistence**:
   - Send `[e2e:budget-spend-zero] 0.30` and observe `run-trace-card` without `run-trace-toggle` and with `run-trace-budget-stop` (`达到费用上限`, `0 / 2 步`, `估算费用 $0.30 / $0.25`).
   - Reload the page (`page.reload()`) and verify both budget-stop banners and `profile-drawer` budget pills persist.
3. **`S9-4` Routine `budget_stopped` in `Activity Feed` with Jump-to-Session & Retry**:
   - Create a derived Bot (`Ops Bot`) and a budgeted Webhook `Routine` (`[e2e:budget-routine] <name> | 1 | 0.50 | [e2e:budget-spend-zero] 0.60`).
   - Verify read-only budget pills (`步数上限：1 步`, `费用上限：$0.50`) in `routines-drawer`, click `routine-run-now-*`, and verify `routine-status-*` becomes `预算熔断`.
   - Switch to `Ops Bot`, open `activity-drawer`, confirm `activity-status-*` is `预算熔断`, click `activity-jump-*` to jump back to `Prime`, re-open `activity-drawer`, click `activity-retry-*`, and confirm two `budget_stopped` runs persist across reload.

## 4. Gotchas

- **Non-exemptible approval contract**: `run_budget` approvals must never render `本会话均允许` (`approval-allow-session` / `attention-allow-session-*`) because each step-cap continuation grants a bounded window (`stepGrant = initialEffectiveMaxSteps`).
- **Zero-tool persistence**: Spend-cap stops can occur before any tool call runs; `RunTraceCard` intentionally omits `run-trace-toggle` when `toolCalls.length === 0` while still rendering `run-trace-budget-stop` live and after reload.
- **Jump-to-Session closes `ActivityDrawer`**: Clicking `activity-jump-*` closes the drawer as it switches threads, so subsequent Retry interactions re-open `activity-drawer` cleanly.
