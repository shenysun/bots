# Agent Guidelines

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`shenysun/bots`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage uses the five default canonical labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` at the repo root and ADRs under `docs/adr/`). See `docs/agents/domain.md`.

### Verification (`verify`)

Product verification is orchestrated solely by `.agents/skills/verify/SKILL.md` (symlinked at `.claude/skills/verify`). Do **not** create a second verification harness, ad-hoc launcher, or `verify-*` script; all E2E execution, preflight (`doctor`), isolation, evidence scanning, and state models live in `tests/` and `scripts/`.

### Spec workflow

Before editing `GLOSSARY.md`, ADRs, or code for a new spec, create a dedicated git worktree and feature branch under `.claude/worktrees/` (e.g. `git worktree add -b feat/spec-<n>-<slug> .claude/worktrees/spec-<n>-<slug> main`) so `main` stays clean.

## Codebase pointers

- **SDK session & transcript**: When working on Claude Agent SDK persistence, session resume, or message projection, read `apps/server/src/transcript/session-store.ts`, `apps/server/src/transcript/projection.ts`, and `apps/server/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` as the single source of truth.
- **Workspace package builds**: `@bots/protocol`, `@bots/client-core`, and `@bots/ui` resolve via `dist/` exports; run `pnpm check` (or `pnpm turbo run typecheck test`) after changing shared packages so upstream `build` runs first.
- **Review, design & concurrency standards**: When designing features/UI flows, reviewing diffs, or changing WebSocket events, run locks, or async resource lifecycles, apply `CODING_STANDARDS.md`.
- **Execution, Machine Bridge & Approval**: `apps/server/src/mcp/computer-mcp.ts`, `apps/server/src/execution/`, and `apps/desktop/src/main/` hold the target routing, bridge, and approval logic; `docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md` explains the design.
- **Local dev without MySQL**: `pnpm dev:memory` runs the stack on in-memory repositories; `config/bots.example.yaml` is the template, and local overrides go in the gitignored `config/bots.local.yaml`.

## Verification policy

- **Staged verification**:
  - `dev` (inner loop): `pnpm check` (plus `pnpm test:e2e:doctor` and `pnpm test:e2e:smoke` when editing UI, auth, `Thread`, `Machine Bridge`, or server HTTP/WS paths).
  - `ticket` (PR / ticket ready): `pnpm check`, `pnpm test:e2e:selfcheck`, `pnpm test:e2e:doctor` + affected fixed E2E (`pnpm test:e2e:smoke`, `--project=web`, `--project=desktop`, or `pnpm test:e2e`), `pnpm test:models` if model-mapped paths changed, and `pnpm review:checklist`.
  - `spec-final` (spec / release sign-off): `pnpm check`, `pnpm test:e2e:selfcheck`, `pnpm test:e2e:doctor` + full `pnpm test:e2e`, `pnpm test:models`, and `pnpm review:checklist`.
- **Model-mapped paths (`pnpm test:models`)**: Required whenever changes touch `apps/server/src/execution/**`, `apps/server/src/mcp/computer-mcp.ts`, `apps/server/src/orchestrator/**`, `apps/server/src/ws/**`, `apps/server/src/repositories/chat-runs-store.ts`, `apps/desktop/src/main/machine-bridge-client.ts`, `packages/client-core/src/machine-bridge-client.ts`, `packages/client-core/src/machine-call-dispatcher.ts`, `packages/client-core/src/session-sync.ts`, `packages/client-core/src/run-events.ts`, `packages/client-core/src/ws-client.ts`, or `tests/models/**`.
- **Tamper-resistant review & commit gate**: `pnpm review:checklist` reads `REVIEW.md` and `docs/verification/reliability-checklist.json` strictly from `origin/main` via git object storage. Commits pass through `.githooks/commit-msg` (`scripts/verification-gate.mjs`, `observe` by default); include accurate `Verified-By: check | e2e-smoke | e2e | models` trailers (or `Unverified-Reason: <explanation>`).
- **Honesty, escalation & flaky-test discipline**:
  - Report every check honestly as `PASS`, `FAIL`, `SKIPPED`, `BLOCKED`, or `UNVERIFIED` against a single commit SHA. Never stitch partial passes across commits, never count skipped `@live` cases as `PASS`, and mark external-target runs (`E2E_SERVER_URL`/`E2E_WEB_URL`) as `UNVERIFIED` for the current worktree.
  - Cap autonomous fix-and-reverify attempts at **3 rounds** per failing item, then escalate to a human with evidence (`tests/artifacts/<run-id>/`).
  - Zero tolerance for flaky-test masking: never add arbitrary sleeps, retries, or weakened assertions; root-cause the flake or remove/quarantine it with a `tests/scenarios/GAP_LEDGER.md` entry and issue.
