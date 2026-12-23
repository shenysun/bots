# Executable TLA+/TLC Concurrency State Models

Finite-state TLA+/TLC models verifying the three highest-risk async protocols in **Bots**:

1. **`Execution Approval` (`specs/ExecutionApproval.tla`)** — approval request, approve/deny, run cancellation, timeout, machine invalidation, and late resolution races.
2. **`Machine Bridge` (`specs/MachineBridge.tla`)** — `Connection Generation` monotonic fencing, reconnect superseding, delayed stale results, in-flight call cancellation, and `Tombstone` idempotent replay.
3. **`Thread` Run Lease (`specs/ThreadRunLease.tla`)** — single active run lock, heartbeat refresh / stale-lease expiry, terminal settlement, and client reconnect snapshot/resume resync with in-flight subscribe token fencing.

Each model includes:
- A **positive contract `.cfg`** (must exit `0` with no invariant violation).
- One or more **negative counterexample `.cfg`** files disabling a critical guard (must exit with TLC invariant-violation code `12` matching the expected invariant name).
- **Source-code guard anchors** in `manifest.mjs` verifying the modeled guards still exist in production TypeScript code.

## Commands

```sh
# 1. Install Java 17+ (once per machine)
# macOS: brew install openjdk@17 && export PATH="/opt/homebrew/opt/openjdk@17/bin:$PATH"
# Ubuntu/Debian: sudo apt-get install -y openjdk-17-jre-headless

# 2. Download & SHA-256-verify pinned tla2tools.jar (into gitignored tests/models/.tools/)
pnpm test:models:install

# 3. Run source-anchor checks, JAR SHA-256 check, and all positive + negative TLC configs
pnpm test:models

# 4. Run zero-Java self-tests (anchor drift, SHA-256 mismatch, missing runtime, gap ledger)
pnpm test:models:selfcheck
```

## Artifacts & Gap Ledger

- Every `pnpm test:models` run writes logs, `summary.json`, and `summary.md` (including the unresolved open-gaps count from `GAP_LEDGER.md`) into gitignored `tests/artifacts/<run-id>/models/`.
- TLC metadata (`-metadir`) is written inside the run artifact directory and cleaned up (`-cleanup`) so model source directories stay clean.
- Missing Java or missing/corrupted `tla2tools.jar` always exits non-zero with setup instructions rather than silently skipping.
