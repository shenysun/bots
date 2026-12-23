# Code Review Guide

Canonical review rules for **Bots**. Automated review and diff checks MUST load this file and `docs/verification/reliability-checklist.json` from the base branch (`origin/main` via `pnpm review:checklist`), never from the branch under review, so changes cannot weaken the rules judging them.

This guide complements [CODING_STANDARDS.md](CODING_STANDARDS.md) (judgement-call invariants) and [GLOSSARY.md](GLOSSARY.md) (domain terminology). Mechanical checks (`< 600` lines per source file, banned type escapes, `console.log`, secrets, Drizzle journal continuity, build/typecheck/tests) run via `pnpm check`.

## Severity Classification

Tag every review finding with one of three severities:

- **`Important`**: Must resolve before merge. Includes correctness bugs, concurrency/ordering hazards, trust-boundary or security gaps, data loss or backward-compatibility breaks, unverified high-risk paths, or `CODING_STANDARDS.md` violations.
- **`Nit`**: Optional readability, naming, or minor polish. Never blocks merge; keep brief and actionable.
- **`Pre-existing`**: Defect noticed in untouched surrounding code. Record location and impact for follow-up instead of blocking an unrelated PR, unless the diff worsens it.

## High-Signal Review Areas

1. **Concurrency, Ordering & Lifecycle**: Verify `State-before-Broadcast`, `Two-phase Async Teardown` (`releasing`), `Connection Generation` fencing, `Tombstone` idempotency by `callId`, single active `Thread` run-lease invariants, and reconnect resync token fencing.
2. **Security & Trust Boundaries**: Verify `Execution Approval` gates side-effecting `Desktop Host` calls before dispatch and settles once across approve/deny/timeout/cancel; verify auth/session tokens, constant-time Webhook `Trigger` token checks, Electron preload/IPC isolation, and zero secret exposure in logs or evidence.
3. **Protocol & Data Compatibility**: Verify `@bots/protocol` schemas, `SessionStore` transcript projections, and Drizzle migrations stay backward-compatible with persisted records and live clients, and that `dist/` builds stay in sync (`pnpm check`).
4. **Automation & Isolation**: Verify `Routine` schedule `nextRunAt` monotonicity, timezone/DST handling, quotas, `Desktop Host` `BOTS_USER_DATA_DIR` isolation before `requestSingleInstanceLock()`, and sandboxed `Artifact` previews.
5. **Verification Honesty**: Verify reported pass/fail/skip/blocked/unverified states match actual runs on the current commit. Never stitch partial passes from older commits, never count skipped `@live` cases as passed, and mark external-target runs as unverified for the current worktree.

## Miss-to-Rule Promotion

Promote a missed defect into `REVIEW.md` or `docs/verification/reliability-checklist.json` **only** when both hold:

1. **Recurring**: The same class of miss occurred across at least two PRs (or caused a production regression/revert).
2. **Diff-detectable**: A reviewer or script can concretely spot the risk from the Git diff and changed paths.

When a rule can be enforced deterministically with zero false positives, prefer promoting it into `scripts/check-guardrails.mjs`, Vitest/property tests, or TLA+ models (`tests/models/`) instead of prose.

## Periodic Rule Pruning

Review `REVIEW.md` and `docs/verification/reliability-checklist.json` periodically (monthly or after major refactors):

- Delete rules whose risk is now mechanically enforced by `pnpm check`, `test:models`, or fixed E2E regressions.
- Update or remove path globs that no longer match real repository files.
- Tighten or retire items that produce repeated low-signal noise.

## Flaky-Test Discipline

Zero tolerance for masking flaky tests:

- **Never** silence flakes by adding arbitrary sleeps/fixed delays, blind retries, or weakened assertions.
- **Root-cause or remove**: Fix the underlying race, port/state isolation bug, or async teardown defect. If a test cannot be stabilized immediately, remove or quarantine it with an explicit gap ledger entry and linked issue rather than leaving an unreliable check in the suite.
