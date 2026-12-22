# Agent Guidelines

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`shenysun/bots`) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage uses the five default canonical labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` at the repo root and ADRs under `docs/adr/`). See `docs/agents/domain.md`.

### Spec workflow

Before editing `GLOSSARY.md`, ADRs, or code for a new spec, create a dedicated git worktree and feature branch under `.claude/worktrees/` (e.g. `git worktree add -b feat/spec-<n>-<slug> .claude/worktrees/spec-<n>-<slug> main`) so `main` stays clean.

## Codebase pointers

- **SDK session & transcript**: When working on Claude Agent SDK persistence, session resume, or message projection, read `apps/server/src/transcript/session-store.ts`, `apps/server/src/transcript/projection.ts`, and `apps/server/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` as the single source of truth.
- **Workspace package builds**: `@bots/protocol`, `@bots/client-core`, and `@bots/ui` resolve via `dist/` exports; run `pnpm check` (or `pnpm turbo run typecheck test`) after changing shared packages so upstream `build` runs first.
- **Review, design & concurrency standards**: When designing features/UI flows, reviewing diffs, or changing WebSocket events, run locks, or async resource lifecycles, apply `CODING_STANDARDS.md`.
- **Execution, Machine Bridge & Approval**: `apps/server/src/mcp/computer-mcp.ts`, `apps/server/src/execution/`, and `apps/desktop/src/main/` hold the target routing, bridge, and approval logic; `docs/adr/0004-desktop-machine-bridge-and-in-band-approval.md` explains the design.
- **Local dev without MySQL**: `pnpm dev:memory` runs the stack on in-memory repositories; `config/bots.example.yaml` is the template, and local overrides go in the gitignored `config/bots.local.yaml`.
