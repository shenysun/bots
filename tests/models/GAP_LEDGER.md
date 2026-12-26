# Concurrency Model Gap Ledger

Explicit tracking of concurrency behaviors not yet exhaustively modeled by TLC under `tests/models/specs/`. The runner parses this table and reports the open count in every run summary.

| ID | Model / Area | Gap | Status | Notes |
| --- | --- | --- | --- | --- |
| MODEL-GAP-01 | Execution Approval | Session-scoped exemption (`allow_for_session`) idle TTL expiry racing with concurrent tool calls | resolved | Modeled in `ExecutionApproval.tla` (concurrent calls, bounded logical clock, idle TTL eviction, TTL refresh on reuse, deny revocation, transient vs hard machine invalidation, `NoExecutionUnderExpiredExemption`) with positive/negative TLC configs and source guard anchors. |
| MODEL-GAP-02 | Machine Bridge | Two-phase `revokeMachine` (`releasingByKey`) racing with simultaneous `hello` reconnection | resolved | Modeled in `MachineBridge.tla` (`releasingGen`, `revokeEpoch`, split-phase `handleHello`, `NoRevokedHostResurrection`, `NoRegisterDuringRelease`) with positive/negative TLC configs and source guard anchors. |
| MODEL-GAP-03 | Machine Bridge | `Tombstone` LRU / byte-budget eviction under bursty `callId` traffic | open | Covered by property tests; `MachineBridge.tla` assumes retained tombstones within the bounded window. |
| MODEL-GAP-04 | Thread Run Lease | Multi-tab concurrent `chat.subscribe` resync across two browsers sharing one `Thread` | open | Current `ThreadRunLease.tla` models a single client resynchronizer against the server. |
| MODEL-GAP-05 | Routine Trigger | Overlapping scheduled `cron` ticks and Webhook `Trigger` invocations racing on one bound `Thread` | open | Future model candidate if `Routine` queue semantics change. |
