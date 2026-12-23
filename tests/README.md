# Bots Real-App E2E Verification (`@bots/e2e`)

Unified Playwright verification package driving real `apps/server`, `apps/web`, and Electron `apps/desktop` builds from the current worktree. Decoupled from `pnpm check` so package unit/property tests stay fast while real-app regressions remain one command away.

For orchestration rules (scope selection by diff/stage, execution order, failure attribution, and reporting), use the single repo-local skill at [`.agents/skills/verify/SKILL.md`](../.agents/skills/verify/SKILL.md) (symlinked at `.claude/skills/verify`).

## Architecture & Controlled Boundary

- **Default non-`@live` regressions**:
  - `tests/global-setup.ts` spawns `apps/server` (`tests/kit/server-launcher.ts`) on `127.0.0.1:3100` in memory-repository mode (`storageMode: 'memory'`, `InMemoryCloudSandboxDriver`, and deterministic `ScriptedInferenceRunner`), plus `apps/web` Vite on `127.0.0.1:5183` proxying API/WS traffic to `127.0.0.1:3100`.
  - `ScriptedInferenceRunner` interprets explicit test directives (`[e2e:shell]`, `[e2e:artifact]`, `[e2e:routine-webhook]`) and invokes the **real** server dispatchers (`computerTools`, `artifactTools`, `selfConfigTools`) and `SessionStore`, exercising real HTTP, `/ws`, `/ws/machine`, `SessionOrchestrator`, `ApprovalCoordinator`, `Machine Bridge`, `Artifact`, `Routine`, and real browser/Electron UI with zero external LLM token cost.
  - Default ports (`3100` / `5183`) are dedicated loopback ports distinct from daily dev defaults (`3000` / `5173`), with `reuseExistingServer: false`.
- **Desktop Electron isolation**:
  - `tests/kit/desktop-launcher.ts` launches the built Electron app (`apps/desktop/dist/`) with a disposable temporary directory passed via `BOTS_USER_DATA_DIR`, applied via `app.setPath('userData', ...)` **before** `requestSingleInstanceLock()`, and verifies `app.getPath('userData')` matches the isolated path.
  - Personal `Desktop Host` credentials, storage, and `Browser Profile` are never touched; temporary directories and processes are cleaned up on teardown.
- **Read-only preflight (`doctor`)**:
  - Standalone `pnpm test:e2e:doctor` and Playwright `globalSetup` share `runDoctor` (`tests/kit/doctor.ts`).
  - Pre-launch verifies local E2E ports are free (or external targets are reachable). Post-launch verifies listening PIDs have working directories inside the current worktree and `GET /healthz` matches `bots-server` (plus `buildCommit`). Any `NOT_READY` aborts with zero tests executed.
  - Setting `E2E_SERVER_URL` or `E2E_WEB_URL` sets `worktreeVerified: false` in `preflight.json`: passing tests against external targets **never** prove current worktree code.

## Prerequisites

```sh
# 1. Build workspace packages (required for @bots/protocol, @bots/server, @bots/desktop dist/)
pnpm build

# 2. Install Playwright Chromium (once per machine / CI runner)
pnpm --filter @bots/e2e exec playwright install chromium
# Linux CI: pnpm --filter @bots/e2e exec playwright install --with-deps chromium
```

Headless Linux Desktop runs require a virtual display (`xvfb-run -a pnpm --filter @bots/e2e exec playwright test --project=desktop`).

## Commands

| Command | Purpose |
| --- | --- |
| `pnpm test:e2e:selfcheck` | Zero-external-dependency Vitest checks for `doctor`, credential guard, desktop launcher, exploration gating, `@live` gating, differential kit, and scenario/skill/CI asset integrity. |
| `pnpm test:e2e:doctor` | Read-only preflight check (port availability, target reachability, active opt-in flags); writes `preflight.json`. |
| `pnpm test:e2e:smoke` | Fast `@smoke` subset (Web auth/`Thread` streaming + Desktop Electron startup/`Machine Bridge`). |
| `pnpm test:e2e` | Full fixed regression suite across both `web` and `desktop` projects (`@live` tests skip unless `E2E_LIVE=1`). |
| `pnpm --filter @bots/e2e exec playwright test --project=web` | Fixed Web regressions only (used in CI `e2e-web` job). |
| `pnpm --filter @bots/e2e exec playwright test --project=desktop` | Fixed Electron Desktop and cross-client `Execution Approval` regressions. |
| `E2E_LIVE=1 pnpm --filter @bots/e2e exec playwright test --grep @live` | Opt-in unscripted Claude Agent SDK live run (real paid LLM credentials required). |
| `E2E_EXPLORE=1 pnpm --filter @bots/e2e exec playwright test --project=explore-web` | Opt-in exploratory probes in `tests/explore/` (excluded from default discovery). |

## Environment Variables

- `E2E_SERVER_PORT` / `E2E_WEB_PORT`: Override default isolated ports (`3100` / `5183`).
- `E2E_SERVER_URL` / `E2E_WEB_URL`: Target external server/Web instances instead of launching local processes (marks `worktreeVerified: false`).
- `E2E_EXPECTED_COMMIT`: Require `GET /healthz` `buildCommit` to match this short commit SHA.
- `E2E_LIVE=1`: Bypass `ScriptedInferenceRunner` to exercise the real `ClaudeSdkInferenceRunner` and enable `@live` tests.
- `E2E_EXPLORE=1`: Append `explore-web` and `explore-desktop` Playwright projects (`tests/explore/`).
- `E2E_RUN_ID` / `E2E_ARTIFACTS_DIR`: Override per-run ID or artifact output directory.
- `BOTS_USER_DATA_DIR`: Electron isolated user-data directory override (managed automatically by `desktop-launcher.ts`).

## Evidence Hygiene & Credential Guard

- Every run writes to gitignored `tests/artifacts/<run-id>/` containing `preflight.json`, `results.json`, `html-report/`, failure screenshots, and failure ARIA snapshots.
- Raw Playwright `trace`, `HAR`, and `video` are disabled (`trace: 'off'`, `video: 'off'`) so session cookies, auth headers, and local storage dumps are not written to disk.
- `EvidenceGuardReporter` and fixture hooks (`tests/kit/evidence-guard.ts`) scan all text/JSON attachments and artifact files for `bots_session` cookies, Bearer tokens, `rtk_` webhook tokens, sensitive JSON fields, provider keys, and test-registered secrets (`registerSecret(...)`). Any match fails the run.
- Process and temp-directory teardown removes only resources owned by the current run while preserving evidence artifacts for inspection.

## Related Guides

- User-POV scenario map & gap ledger: [`tests/scenarios/INDEX.md`](./scenarios/INDEX.md) and [`tests/scenarios/GAP_LEDGER.md`](./scenarios/GAP_LEDGER.md)
- Exploratory probes: [`tests/explore/README.md`](./explore/README.md)
- TLA+/TLC concurrency models: [`tests/models/README.md`](./models/README.md)
- Single verification orchestrator: [`.agents/skills/verify/SKILL.md`](../.agents/skills/verify/SKILL.md)
