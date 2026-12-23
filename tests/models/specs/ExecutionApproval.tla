---- MODULE ExecutionApproval ----
\* Models Execution Approval lifecycle across ApprovalCoordinator and
\* DesktopHostExecutionTarget: request, approve/deny, run cancellation,
\* timeout, machine invalidation, and late resolution races.
\*
\* Anchors:
\*   - apps/server/src/execution/approval-coordinator.ts
\*   - apps/server/src/execution/desktop-target-adapter.ts

CONSTANT EnableSingleSettlementGuard

VARIABLES
  state,
  outcome,
  settledOutcome,
  pendingPresent,
  runAborted,
  approvalPromiseResolved,
  sideEffectExecuted

vars == <<
  state,
  outcome,
  settledOutcome,
  pendingPresent,
  runAborted,
  approvalPromiseResolved,
  sideEffectExecuted
>>

Outcomes == {"none", "allowed", "denied", "timed_out", "cancelled"}
States == {"idle", "pending", "settled"}

TypeOK ==
  /\ state \in States
  /\ outcome \in Outcomes
  /\ settledOutcome \in Outcomes
  /\ pendingPresent \in BOOLEAN
  /\ runAborted \in BOOLEAN
  /\ approvalPromiseResolved \in BOOLEAN
  /\ sideEffectExecuted \in BOOLEAN

Init ==
  /\ state = "idle"
  /\ outcome = "none"
  /\ settledOutcome = "none"
  /\ pendingPresent = FALSE
  /\ runAborted = FALSE
  /\ approvalPromiseResolved = FALSE
  /\ sideEffectExecuted = FALSE

AbortBeforeRequest ==
  /\ state = "idle"
  /\ ~runAborted
  /\ runAborted' = TRUE
  /\ UNCHANGED <<state, outcome, settledOutcome, pendingPresent, approvalPromiseResolved, sideEffectExecuted>>

RequestApprovalWhenAborted ==
  /\ state = "idle"
  /\ runAborted
  /\ state' = "settled"
  /\ outcome' = "cancelled"
  /\ settledOutcome' = "cancelled"
  /\ pendingPresent' = FALSE
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted>>

RequestApproval ==
  /\ state = "idle"
  /\ ~runAborted
  /\ state' = "pending"
  /\ pendingPresent' = TRUE
  /\ UNCHANGED <<outcome, settledOutcome, runAborted, approvalPromiseResolved, sideEffectExecuted>>

ResolveApprove ==
  /\ state = "pending"
  /\ pendingPresent
  /\ state' = "settled"
  /\ outcome' = "allowed"
  /\ settledOutcome' = "allowed"
  /\ pendingPresent' = FALSE
  /\ approvalPromiseResolved' = TRUE
  /\ UNCHANGED <<runAborted, sideEffectExecuted>>

ResolveDeny ==
  /\ state = "pending"
  /\ pendingPresent
  /\ state' = "settled"
  /\ outcome' = "denied"
  /\ settledOutcome' = "denied"
  /\ pendingPresent' = FALSE
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted>>

TimeoutApproval ==
  /\ state = "pending"
  /\ pendingPresent
  /\ state' = "settled"
  /\ outcome' = "timed_out"
  /\ settledOutcome' = "timed_out"
  /\ pendingPresent' = FALSE
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted>>

CancelRun ==
  /\ state = "pending"
  /\ pendingPresent
  /\ state' = "settled"
  /\ outcome' = "cancelled"
  /\ settledOutcome' = "cancelled"
  /\ pendingPresent' = FALSE
  /\ runAborted' = TRUE
  /\ UNCHANGED <<approvalPromiseResolved, sideEffectExecuted>>

InvalidateMachine ==
  /\ state = "pending"
  /\ pendingPresent
  /\ state' = "settled"
  /\ outcome' = "cancelled"
  /\ settledOutcome' = "cancelled"
  /\ pendingPresent' = FALSE
  /\ UNCHANGED <<runAborted, approvalPromiseResolved, sideEffectExecuted>>

\* Models a late user approval arriving after cancel/timeout/deny.
\* With EnableSingleSettlementGuard = TRUE (this.pending.get returns undefined),
\* late resolutions are no-ops. Removing the guard lets a late approval resolve
\* the gate and trigger side-effect execution after settlement.
LateResolveApprove ==
  /\ state = "settled"
  /\ ~pendingPresent
  /\ settledOutcome /= "allowed"
  /\ ~approvalPromiseResolved
  /\ IF EnableSingleSettlementGuard
     THEN UNCHANGED vars
     ELSE /\ approvalPromiseResolved' = TRUE
          /\ UNCHANGED <<state, outcome, settledOutcome, pendingPresent, runAborted, sideEffectExecuted>>

LateTimerOrCancelNoOp ==
  /\ state = "settled"
  /\ ~pendingPresent
  /\ UNCHANGED vars

ExecuteSideEffect ==
  /\ approvalPromiseResolved
  /\ ~sideEffectExecuted
  /\ sideEffectExecuted' = TRUE
  /\ UNCHANGED <<state, outcome, settledOutcome, pendingPresent, runAborted, approvalPromiseResolved>>

Done ==
  /\ state = "settled"
  /\ (~approvalPromiseResolved \/ sideEffectExecuted)
  /\ UNCHANGED vars

Next ==
  \/ AbortBeforeRequest
  \/ RequestApprovalWhenAborted
  \/ RequestApproval
  \/ ResolveApprove
  \/ ResolveDeny
  \/ TimeoutApproval
  \/ CancelRun
  \/ InvalidateMachine
  \/ LateResolveApprove
  \/ LateTimerOrCancelNoOp
  \/ ExecuteSideEffect
  \/ Done

Spec == Init /\ [][Next]_vars

NoSideEffectWithoutApproval ==
  sideEffectExecuted => (outcome = "allowed" /\ settledOutcome = "allowed")

SingleSettlement ==
  (settledOutcome /= "none") => (outcome = settledOutcome /\ ~pendingPresent)

====
