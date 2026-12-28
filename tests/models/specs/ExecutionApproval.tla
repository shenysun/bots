---- MODULE ExecutionApproval ----
\* Models Execution Approval lifecycle across ApprovalCoordinator and
\* DesktopHostExecutionTarget: request, allow_once / allow_for_session,
\* deny, run cancellation, timeout, transient vs hard machine invalidation,
\* late resolution races, session-scoped exemption idle TTL expiry,
\* and tainted-turn exemption bypass + per-call tainted snapshot semantics
\* racing with concurrent tool calls.
\*
\* Scope boundary: this model verifies concurrent calls within one
\* (userId, sessionId, machineId, category) scope for a session-exemptible
\* category. Cross-scope (user/session/machine/category) and non-exemptible
\* category isolation (human_handoff, routine_write, file_delete, run_budget) remain covered by
\* server Vitest suites and manifest source guard anchors.
\*
\* Anchors:
\*   - apps/server/src/execution/approval-coordinator.ts
\*   - apps/server/src/execution/desktop-target-adapter.ts
\*   - packages/protocol/src/domain.ts

EXTENDS Naturals

CONSTANTS
  Calls,
  MaxClock,
  ExemptionTtl,
  EnableSingleSettlementGuard,
  EnableExemptionTtlGuard,
  EnableTaintGuard

VARIABLES
  state,
  outcome,
  settledOutcome,
  pendingPresent,
  runAborted,
  approvalPromiseResolved,
  sideEffectExecuted,
  exemptedWhileExpired,
  clock,
  exemptionActive,
  exemptionLastUsed,
  turnTainted,
  pendingTainted,
  exemptedWhileTainted,
  sessionExemptionGrantedWhileTainted

vars == <<
  state,
  outcome,
  settledOutcome,
  pendingPresent,
  runAborted,
  approvalPromiseResolved,
  sideEffectExecuted,
  exemptedWhileExpired,
  clock,
  exemptionActive,
  exemptionLastUsed,
  turnTainted,
  pendingTainted,
  exemptedWhileTainted,
  sessionExemptionGrantedWhileTainted
>>

Outcomes == {"none", "allowed", "exempted", "denied", "timed_out", "cancelled"}
States == {"idle", "pending", "settled"}

TypeOK ==
  /\ state \in [Calls -> States]
  /\ outcome \in [Calls -> Outcomes]
  /\ settledOutcome \in [Calls -> Outcomes]
  /\ pendingPresent \in [Calls -> BOOLEAN]
  /\ runAborted \in [Calls -> BOOLEAN]
  /\ approvalPromiseResolved \in [Calls -> BOOLEAN]
  /\ sideEffectExecuted \in [Calls -> BOOLEAN]
  /\ exemptedWhileExpired \in [Calls -> BOOLEAN]
  /\ clock \in 0..MaxClock
  /\ exemptionActive \in BOOLEAN
  /\ exemptionLastUsed \in 0..MaxClock
  /\ exemptionLastUsed <= clock
  /\ turnTainted \in BOOLEAN
  /\ pendingTainted \in [Calls -> BOOLEAN]
  /\ exemptedWhileTainted \in [Calls -> BOOLEAN]
  /\ sessionExemptionGrantedWhileTainted \in BOOLEAN

Init ==
  /\ state = [c \in Calls |-> "idle"]
  /\ outcome = [c \in Calls |-> "none"]
  /\ settledOutcome = [c \in Calls |-> "none"]
  /\ pendingPresent = [c \in Calls |-> FALSE]
  /\ runAborted = [c \in Calls |-> FALSE]
  /\ approvalPromiseResolved = [c \in Calls |-> FALSE]
  /\ sideEffectExecuted = [c \in Calls |-> FALSE]
  /\ exemptedWhileExpired = [c \in Calls |-> FALSE]
  /\ clock = 0
  /\ exemptionActive = FALSE
  /\ exemptionLastUsed = 0
  /\ turnTainted = FALSE
  /\ pendingTainted = [c \in Calls |-> FALSE]
  /\ exemptedWhileTainted = [c \in Calls |-> FALSE]
  /\ sessionExemptionGrantedWhileTainted = FALSE

TickClock ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, outcome, settledOutcome, pendingPresent, runAborted,
                 approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, exemptionActive, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

TaintTurn ==
  /\ ~turnTainted
  /\ turnTainted' = TRUE
  /\ UNCHANGED <<state, outcome, settledOutcome, pendingPresent, runAborted,
                 approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, clock, exemptionActive, exemptionLastUsed,
                 pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

AbortBeforeRequest(c) ==
  /\ state[c] = "idle"
  /\ ~runAborted[c]
  /\ runAborted' = [runAborted EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<state, outcome, settledOutcome, pendingPresent,
                 approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, clock, exemptionActive, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

RequestApprovalWhenAborted(c) ==
  /\ state[c] = "idle"
  /\ runAborted[c]
  /\ state' = [state EXCEPT ![c] = "settled"]
  /\ outcome' = [outcome EXCEPT ![c] = "cancelled"]
  /\ settledOutcome' = [settledOutcome EXCEPT ![c] = "cancelled"]
  /\ pendingPresent' = [pendingPresent EXCEPT ![c] = FALSE]
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, clock, exemptionActive, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

\* Mirrors ApprovalCoordinator.requestApproval + hasSessionExemption:
\* 1. Tainted turn (guarded by EnableTaintGuard) bypasses exemptionActive
\*    without clearing it and snapshots pendingTainted[c] = TRUE.
\* 2. Active exemption past idle TTL (guarded by EnableExemptionTtlGuard) is
\*    evicted and the call falls through to interactive pending approval.
\* 3. Active exemption (fresh, or stale/tainted when guard = FALSE)
\*    refreshes lastUsedAt and settles immediately as exempted.
\* 4. No active exemption moves the call to interactive pending approval,
\*    snapshotting pendingTainted[c] = turnTainted.
RequestApproval(c) ==
  /\ state[c] = "idle"
  /\ ~runAborted[c]
  /\ IF turnTainted /\ EnableTaintGuard
     THEN /\ state' = [state EXCEPT ![c] = "pending"]
          /\ pendingPresent' = [pendingPresent EXCEPT ![c] = TRUE]
          /\ pendingTainted' = [pendingTainted EXCEPT ![c] = TRUE]
          /\ UNCHANGED <<outcome, settledOutcome, runAborted,
                         approvalPromiseResolved, sideEffectExecuted,
                         exemptedWhileExpired, clock, exemptionActive,
                         exemptionLastUsed, turnTainted, exemptedWhileTainted,
                         sessionExemptionGrantedWhileTainted>>
     ELSE IF exemptionActive /\ EnableExemptionTtlGuard /\ (clock - exemptionLastUsed >= ExemptionTtl)
     THEN /\ exemptionActive' = FALSE
          /\ state' = [state EXCEPT ![c] = "pending"]
          /\ pendingPresent' = [pendingPresent EXCEPT ![c] = TRUE]
          /\ pendingTainted' = [pendingTainted EXCEPT ![c] = turnTainted]
          /\ UNCHANGED <<outcome, settledOutcome, runAborted,
                         approvalPromiseResolved, sideEffectExecuted,
                         exemptedWhileExpired, clock, exemptionLastUsed,
                         turnTainted, exemptedWhileTainted,
                         sessionExemptionGrantedWhileTainted>>
     ELSE IF exemptionActive
     THEN /\ exemptedWhileExpired' = [exemptedWhileExpired EXCEPT ![c] = (clock - exemptionLastUsed >= ExemptionTtl)]
          /\ exemptedWhileTainted' = [exemptedWhileTainted EXCEPT ![c] = turnTainted]
          /\ exemptionLastUsed' = clock
          /\ state' = [state EXCEPT ![c] = "settled"]
          /\ outcome' = [outcome EXCEPT ![c] = "exempted"]
          /\ settledOutcome' = [settledOutcome EXCEPT ![c] = "exempted"]
          /\ pendingPresent' = [pendingPresent EXCEPT ![c] = FALSE]
          /\ approvalPromiseResolved' = [approvalPromiseResolved EXCEPT ![c] = TRUE]
          /\ UNCHANGED <<runAborted, sideEffectExecuted, clock, exemptionActive,
                         turnTainted, pendingTainted,
                         sessionExemptionGrantedWhileTainted>>
     ELSE /\ state' = [state EXCEPT ![c] = "pending"]
          /\ pendingPresent' = [pendingPresent EXCEPT ![c] = TRUE]
          /\ pendingTainted' = [pendingTainted EXCEPT ![c] = turnTainted]
          /\ UNCHANGED <<outcome, settledOutcome, runAborted,
                         approvalPromiseResolved, sideEffectExecuted,
                         exemptedWhileExpired, clock, exemptionActive,
                         exemptionLastUsed, turnTainted, exemptedWhileTainted,
                         sessionExemptionGrantedWhileTainted>>

ResolveAllowOnce(c) ==
  /\ state[c] = "pending"
  /\ pendingPresent[c]
  /\ state' = [state EXCEPT ![c] = "settled"]
  /\ outcome' = [outcome EXCEPT ![c] = "allowed"]
  /\ settledOutcome' = [settledOutcome EXCEPT ![c] = "allowed"]
  /\ pendingPresent' = [pendingPresent EXCEPT ![c] = FALSE]
  /\ approvalPromiseResolved' = [approvalPromiseResolved EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<runAborted, sideEffectExecuted, exemptedWhileExpired,
                 clock, exemptionActive, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

ResolveAllowForSession(c) ==
  /\ state[c] = "pending"
  /\ pendingPresent[c]
  /\ ~(pendingTainted[c] /\ EnableTaintGuard)
  /\ state' = [state EXCEPT ![c] = "settled"]
  /\ outcome' = [outcome EXCEPT ![c] = "allowed"]
  /\ settledOutcome' = [settledOutcome EXCEPT ![c] = "allowed"]
  /\ pendingPresent' = [pendingPresent EXCEPT ![c] = FALSE]
  /\ approvalPromiseResolved' = [approvalPromiseResolved EXCEPT ![c] = TRUE]
  /\ exemptionActive' = TRUE
  /\ exemptionLastUsed' = clock
  /\ sessionExemptionGrantedWhileTainted' =
       (sessionExemptionGrantedWhileTainted \/ pendingTainted[c])
  /\ UNCHANGED <<runAborted, sideEffectExecuted, exemptedWhileExpired, clock,
                 turnTainted, pendingTainted, exemptedWhileTainted>>

ResolveDeny(c) ==
  /\ state[c] = "pending"
  /\ pendingPresent[c]
  /\ state' = [state EXCEPT ![c] = "settled"]
  /\ outcome' = [outcome EXCEPT ![c] = "denied"]
  /\ settledOutcome' = [settledOutcome EXCEPT ![c] = "denied"]
  /\ pendingPresent' = [pendingPresent EXCEPT ![c] = FALSE]
  /\ exemptionActive' = FALSE
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, clock, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

TimeoutApproval(c) ==
  /\ state[c] = "pending"
  /\ pendingPresent[c]
  /\ state' = [state EXCEPT ![c] = "settled"]
  /\ outcome' = [outcome EXCEPT ![c] = "timed_out"]
  /\ settledOutcome' = [settledOutcome EXCEPT ![c] = "timed_out"]
  /\ pendingPresent' = [pendingPresent EXCEPT ![c] = FALSE]
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, clock, exemptionActive, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

CancelRun(c) ==
  /\ state[c] = "pending"
  /\ pendingPresent[c]
  /\ state' = [state EXCEPT ![c] = "settled"]
  /\ outcome' = [outcome EXCEPT ![c] = "cancelled"]
  /\ settledOutcome' = [settledOutcome EXCEPT ![c] = "cancelled"]
  /\ pendingPresent' = [pendingPresent EXCEPT ![c] = FALSE]
  /\ runAborted' = [runAborted EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, clock, exemptionActive, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

\* Transient machine invalidation (disconnect / reconnect supersede):
\* clearExemptions = FALSE cancels all pending calls while preserving exemptionActive.
InvalidateMachineTransient ==
  /\ \E c \in Calls : state[c] = "pending" /\ pendingPresent[c]
  /\ state' = [c \in Calls |-> IF state[c] = "pending" /\ pendingPresent[c] THEN "settled" ELSE state[c]]
  /\ outcome' = [c \in Calls |-> IF state[c] = "pending" /\ pendingPresent[c] THEN "cancelled" ELSE outcome[c]]
  /\ settledOutcome' = [c \in Calls |-> IF state[c] = "pending" /\ pendingPresent[c] THEN "cancelled" ELSE settledOutcome[c]]
  /\ pendingPresent' = [c \in Calls |-> IF state[c] = "pending" /\ pendingPresent[c] THEN FALSE ELSE pendingPresent[c]]
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, clock, exemptionActive, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

\* Hard machine invalidation (disable remoteUse / remove machine / invalidateSession):
\* clearExemptions = TRUE cancels all pending calls and clears exemptionActive.
InvalidateMachineHard ==
  /\ exemptionActive \/ (\E c \in Calls : state[c] = "pending" /\ pendingPresent[c])
  /\ state' = [c \in Calls |-> IF state[c] = "pending" /\ pendingPresent[c] THEN "settled" ELSE state[c]]
  /\ outcome' = [c \in Calls |-> IF state[c] = "pending" /\ pendingPresent[c] THEN "cancelled" ELSE outcome[c]]
  /\ settledOutcome' = [c \in Calls |-> IF state[c] = "pending" /\ pendingPresent[c] THEN "cancelled" ELSE settledOutcome[c]]
  /\ pendingPresent' = [c \in Calls |-> IF state[c] = "pending" /\ pendingPresent[c] THEN FALSE ELSE pendingPresent[c]]
  /\ exemptionActive' = FALSE
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted,
                 exemptedWhileExpired, clock, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

\* Models a late user approval arriving after cancel/timeout/deny.
\* With EnableSingleSettlementGuard = TRUE (this.pending.get returns undefined),
\* late resolutions are no-ops. Removing the guard lets a late approval resolve
\* the gate and trigger side-effect execution after settlement.
LateResolveApprove(c) ==
  /\ state[c] = "settled"
  /\ ~pendingPresent[c]
  /\ settledOutcome[c] \notin {"allowed", "exempted"}
  /\ ~approvalPromiseResolved[c]
  /\ IF EnableSingleSettlementGuard
     THEN UNCHANGED vars
     ELSE /\ approvalPromiseResolved' = [approvalPromiseResolved EXCEPT ![c] = TRUE]
          /\ UNCHANGED <<state, outcome, settledOutcome, pendingPresent,
                         runAborted, sideEffectExecuted, exemptedWhileExpired,
                         clock, exemptionActive, exemptionLastUsed,
                         turnTainted, pendingTainted, exemptedWhileTainted,
                         sessionExemptionGrantedWhileTainted>>

LateTimerOrCancelNoOp(c) ==
  /\ state[c] = "settled"
  /\ ~pendingPresent[c]
  /\ UNCHANGED vars

ExecuteSideEffect(c) ==
  /\ approvalPromiseResolved[c]
  /\ ~sideEffectExecuted[c]
  /\ sideEffectExecuted' = [sideEffectExecuted EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<state, outcome, settledOutcome, pendingPresent, runAborted,
                 approvalPromiseResolved, exemptedWhileExpired,
                 clock, exemptionActive, exemptionLastUsed,
                 turnTainted, pendingTainted, exemptedWhileTainted,
                 sessionExemptionGrantedWhileTainted>>

Done ==
  /\ \A c \in Calls :
       state[c] = "settled" /\ (~approvalPromiseResolved[c] \/ sideEffectExecuted[c])
  /\ UNCHANGED vars

Next ==
  \/ TickClock
  \/ TaintTurn
  \/ \E c \in Calls : AbortBeforeRequest(c)
  \/ \E c \in Calls : RequestApprovalWhenAborted(c)
  \/ \E c \in Calls : RequestApproval(c)
  \/ \E c \in Calls : ResolveAllowOnce(c)
  \/ \E c \in Calls : ResolveAllowForSession(c)
  \/ \E c \in Calls : ResolveDeny(c)
  \/ \E c \in Calls : TimeoutApproval(c)
  \/ \E c \in Calls : CancelRun(c)
  \/ InvalidateMachineTransient
  \/ InvalidateMachineHard
  \/ \E c \in Calls : LateResolveApprove(c)
  \/ \E c \in Calls : LateTimerOrCancelNoOp(c)
  \/ \E c \in Calls : ExecuteSideEffect(c)
  \/ Done

Spec == Init /\ [][Next]_vars

NoSideEffectWithoutApproval ==
  \A c \in Calls :
    sideEffectExecuted[c] =>
      (outcome[c] \in {"allowed", "exempted"} /\ settledOutcome[c] = outcome[c])

NoExecutionUnderExpiredExemption ==
  \A c \in Calls :
    sideEffectExecuted[c] => ~exemptedWhileExpired[c]

SingleSettlement ==
  \A c \in Calls :
    (settledOutcome[c] /= "none") =>
      (outcome[c] = settledOutcome[c] /\ ~pendingPresent[c])

NoExemptionBypassWhileTainted ==
  \A c \in Calls :
    sideEffectExecuted[c] => ~exemptedWhileTainted[c]

NoSessionExemptionGrantedWhileTainted ==
  ~sessionExemptionGrantedWhileTainted

====
