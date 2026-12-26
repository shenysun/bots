---
name: verify
description: Single product verification orchestrator for Bots. Selects verification scope by diff and delivery stage (dev, ticket, spec-final), runs preflight/E2E/models/checklist in strict order, attributes failures, enforces the 3-round escalation cap, and emits honest pass/fail/skip/blocked/unverified reports.
---

# Verify — Single Product Verification Orchestrator

This skill is the **sole product verification entrypoint** for **Bots**. It performs orchestration only and contains **zero** duplicate driver logic: all server/Electron startup, port-ownership preflight, isolation, evidence scanning, property checks, state models, and base-branch checklists live in `tests/` and `scripts/` and are invoked exclusively via repository `pnpm` commands.

Never create a second verification harness, ad-hoc launcher, or `verify-*` script.

## 1. Stage & Diff Scope Selection

Select the verification stage from the caller's intent (default to `ticket` before claiming a task/PR ready):

| Stage | Mandatory Commands | Conditional / Optional |
| --- | --- | --- |
| **`dev`** (fast inner-loop) | `pnpm check` | Run `pnpm test:e2e:doctor` + `pnpm test:e2e:smoke` when editing Web/Desktop UI, auth, `Thread`, `Machine Bridge`, or server HTTP/WS flows. |
| **`ticket`** (ticket / PR ready) | 1. `pnpm check`<br>2. `pnpm test:e2e:selfcheck`<br>3. `pnpm test:e2e:doctor` + affected fixed E2E (`pnpm test:e2e:smoke` or targeted `--project=web` / `--project=desktop` / `pnpm test:e2e`)<br>4. `pnpm review:checklist` | Run `pnpm test:models` whenever diff touches any **Model-Mapped Path** below. Run `E2E_EXPLORE=1` probes only if an edge case is uncovered by `tests/scenarios/INDEX.md` (check `tests/scenarios/GAP_LEDGER.md`). |
| **`spec-final`** (spec / release sign-off) | 1. `pnpm check`<br>2. `pnpm test:e2e:selfcheck`<br>3. `pnpm test:e2e:doctor` + full `pnpm test:e2e` (Web + Desktop)<br>4. `pnpm test:models`<br>5. `pnpm review:checklist` | Optional opt-in `E2E_LIVE=1` live SDK smoke if explicitly requested and credentials are available (never required by default). |

### Model-Mapped Paths (Mandatory `pnpm test:models`)

The canonical machine-readable path globs live in `docs/verification/reliability-checklist.json` (rules `execution-approval`, `machine-bridge-ws`, and `orchestrator-reconnect-resync`, checked automatically by `pnpm review:checklist`), and the exact model-to-code anchors live in `tests/models/manifest.mjs`:

- **`Execution Approval` (`ExecutionApproval.tla`)** → `execution-approval` rule in `docs/verification/reliability-checklist.json`
- **`Machine Bridge` (`MachineBridge.tla`)** → `machine-bridge-ws` rule in `docs/verification/reliability-checklist.json`
- **`Thread` Run Lease (`ThreadRunLease.tla`)** → `orchestrator-reconnect-resync` rule in `docs/verification/reliability-checklist.json`

If `git diff --name-only` touches `tests/models/**` or triggers any of those three checklist rules, `pnpm test:models` MUST run.

### Scenario Mapping (`tests/scenarios/INDEX.md`)

Match changed areas to user-POV scenarios:
- Auth / `Thread` / transcripts → `S1` (`web-auth-and-thread.spec.ts`)
- Desktop shell / `BOTS_USER_DATA_DIR` / `Machine Bridge` → `S2` (`desktop/smoke.spec.ts`)
- `Execution Approval` / `Execution Target` routing → `S3` (`desktop/execution-approval.spec.ts`)
- `Artifact` / sidebar `Space` → `S4` (`web-artifact.spec.ts`)
- `Routine` / Webhook `Trigger` → `S5` (`web-routine-webhook.spec.ts`)
- `Group` multi-bot routing → `S6` (`web-group-routing.spec.ts`)
- `Skill` authoring & mounting → `S7` (`web-skill-mounting.spec.ts`)
- `Browser Profile` automation on `Desktop Host` → `S8` (`desktop/browser-profile.spec.ts`)
- E2B `Cloud Sandbox`, live Chromium JPEG streaming → listed in `tests/scenarios/GAP_LEDGER.md`; report explicitly as `UNVERIFIED` by fixed E2E unless probed via `E2E_EXPLORE=1`.

## 2. Strict Execution Order

Execute checks in this exact sequence on the **current commit SHA** (`git rev-parse --short HEAD`). Stop early on blocking preflight failures rather than running against an invalid environment:

1. **Preflight & Build/Static Foundation**:
   - Run `pnpm check` (lint guardrails, workspace `dist/` build, typecheck, Vitest + `fast-check` property suites, `test:models:selfcheck`, `test:gates`).
   - Before any Playwright run, run `pnpm test:e2e:doctor`. If `status=NOT_READY`, **stop immediately** with status `BLOCKED` and fix the environment (e.g. free ports `3100`/`5183` or verify external URL) before executing tests.
2. **Fixed Regressions**:
   - Run `pnpm test:e2e:selfcheck`.
   - Run the scoped fixed E2E command (`pnpm test:e2e:smoke`, `pnpm --filter @bots/e2e exec playwright test --project=web`, `--project=desktop`, or full `pnpm test:e2e`).
3. **Opt-In Exploration (Only When Needed)**:
   - Only when probing uncovered behavior (e.g., gap ledger items or reproduction hypotheses), place a temporary probe under `tests/explore/` and run `E2E_EXPLORE=1 pnpm --filter @bots/e2e exec playwright test --project=explore-web` (or `explore-desktop`). Promote durable regressions into `tests/specs/` or remove throwaway probes before commit.
4. **Executable State Models**:
   - Run `pnpm test:models` when triggered by stage (`spec-final`) or model-mapped paths. If Java 17+ or `tla2tools.jar` is missing, report `BLOCKED` (with `pnpm test:models:install` / JDK 17 instructions) — never treat missing runtime as `PASS` or `SKIPPED`.
5. **Tamper-Resistant Reliability Checklist**:
   - Run `pnpm review:checklist` (reads `REVIEW.md` and `docs/verification/reliability-checklist.json` from `origin/main` via git object storage). Address every triggered item explicitly.

## 3. Failure Attribution & Flaky-Test Discipline

When any check fails, classify the failure into exactly one bucket before changing code:

1. **Environment / Preflight (`BLOCKED`)**: Occupied E2E ports, missing `dist/` build, missing Playwright Chromium binary, missing headless display (`xvfb-run`), missing JDK 17 / `tla2tools.jar`, or unreachable external URL. Fix environment first; do not edit product or test code to mask it.
2. **Product Defect (`FAIL`)**: Real application bug, broken contract, missing guard, or violated TLA+ invariant/anchor. Fix the production root cause, rebuild, and re-run verification from step 1 on the new commit.
3. **Test Harness / Selector Defect (`FAIL`)**: Stale `data-testid`, outdated scripted directive, or test-only cleanup bug where production behavior is confirmed correct. Fix the harness cleanly without weakening behavioral assertions.

**Zero flaky-test masking**:
- Never silence a failure by adding arbitrary sleeps/fixed waits, retries, or weaker assertions.
- Root-cause the race/isolation bug, or remove/quarantine the test with an explicit `tests/scenarios/GAP_LEDGER.md` entry and linked issue.

## 4. Bounded 3-Round Human Escalation Cap

For any single failing check or defect:
- Allow **at most 3 consecutive fix-and-reverify rounds** autonomously.
- If the failure persists after round 3, **stop immediately** and escalate to a human maintainer with:
  1. Exact commit SHA and failing command(s).
  2. Artifact directory path (`tests/artifacts/<run-id>/`) and failure classification.
  3. Summary of the 3 attempted hypotheses/fixes and why each did not resolve the failure.

## 5. Honest Reporting & Commit Trailers

Every verification report MUST record the single current commit SHA and assign each item one of five explicit statuses:

- **`PASS`**: Executed cleanly on the current commit and passed all assertions (including `EvidenceGuardReporter`).
- **`FAIL`**: Executed on the current commit and failed assertions, credential guard, or TLC invariants/anchors.
- **`SKIPPED`**: Explicitly gated off by design (e.g. `@live` tests when `E2E_LIVE` is unset). **Never** count `SKIPPED` as `PASS`.
- **`BLOCKED`**: Could not execute due to preflight `NOT_READY`, missing JDK 17/Chromium, or unavailable display.
- **`UNVERIFIED`**: Not executed in this stage (e.g. Desktop E2E on a Web-only run, `GAP_LEDGER.md` areas, or any external-target run where `preflight.json` has `worktreeVerified: false`).

### Non-Negotiable Honesty Rules

- **No cross-commit stitching**: Never combine a `PASS` from an older commit with a new diff; re-run affected suites after the final code edit.
- **External targets do not prove the worktree**: If `E2E_SERVER_URL` or `E2E_WEB_URL` was set, explicitly state `worktreeVerified: false`.
- **Commit verification trailers**: Match the commit's `Verified-By:` trailer strictly to what actually passed on the final code (`check`, `e2e-smoke`, `e2e`, `models`, or `none` paired with `Unverified-Reason: <explanation>` when partial/blocked).
