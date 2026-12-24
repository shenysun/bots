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

Before editing `GLOSSARY.md`, ADRs, or code for a new spec, create a dedicated git worktree and feature branch under `.claude/worktrees/` (e.g. `git worktree add -b feat/spec-<n>-<slug> .claude/worktrees/spec-<n>-<slug> main`) so `main` stays clean. When merging parallel spec branches with colliding Drizzle migrations or ADRs, follow `docs/agents/merge-parallel-specs.md`.

## Codebase pointers

- **SDK session & transcript**: When working on Claude Agent SDK persistence, session resume, or message projection, read `apps/server/src/transcript/session-store.ts`, `apps/server/src/transcript/projection.ts`, and `apps/server/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` as the single source of truth.
- **Workspace package builds**: `@bots/protocol`, `@bots/client-core`, and `@bots/ui` resolve via `dist/` exports; run `pnpm check` (or `pnpm turbo run typecheck test`) after changing shared packages so upstream `build` runs first.
- **Review, design & concurrency standards**: When designing features/UI flows, reviewing diffs, or changing WebSocket events, run locks, or async resource lifecycles, apply `CODING_STANDARDS.md`.
- **Execution, Machine Bridge & Approval**: `apps/server/src/mcp/computer-mcp.ts`, `apps/server/src/execution/`, and `apps/desktop/src/main/` hold the target routing, bridge, and approval logic; `docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md` explains the design.
- **Local dev without MySQL**: `pnpm dev:memory` runs the stack on in-memory repositories; `config/bots.example.yaml` is the template, and local overrides go in the gitignored `config/bots.local.yaml`.

## Verification policy

- **Staged gates (`dev` / `ticket` / `spec-final`)**: Follow `.agents/skills/verify/SKILL.md` for exact commands (`pnpm check`, `pnpm test:e2e`, `pnpm test:models` when touching paths in `docs/verification/reliability-checklist.json`, and `pnpm review:checklist` which reads `origin/main` baseline rules).
- **Commit trailers**: Include `Verified-By: check | e2e-smoke | e2e | models` (or `Unverified-Reason: <reason>`) in every commit message for `.githooks/commit-msg`.
- **Honesty & flake discipline**: Report `PASS`/`FAIL`/`SKIPPED`/`BLOCKED`/`UNVERIFIED` against one SHA (never stitch partial runs across commits); cap fix-and-reverify at 3 rounds before escalating; never mask flaky tests with sleeps or weakened assertions.
