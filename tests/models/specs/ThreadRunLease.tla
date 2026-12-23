---- MODULE ThreadRunLease ----
\* Models Thread run-lease claiming, heartbeat refresh / stale-lease expiry,
\* terminal settlement (completed/cancelled/failed), and client reconnect
\* snapshot/resume resynchronization with in-flight subscribe token fencing.
\*
\* Anchors:
\*   - apps/server/src/repositories/chat-runs-store.ts
\*   - apps/server/src/orchestrator/zombie-sweeper.ts
\*   - apps/server/src/orchestrator/run-buffer.ts
\*   - packages/client-core/src/session-sync.ts

EXTENDS Naturals

CONSTANTS
  RunIds,
  MaxToken,
  EnableSubscribeTokenFence,
  EnableClearErrorOnActive

VARIABLES
  runStatus,
  leaseAlive,
  clientActiveRun,
  clientObservedTerminal,
  clientErrorBadge,
  nextToken,
  inFlightSubToken,
  inFlightAnswers

vars == <<
  runStatus,
  leaseAlive,
  clientActiveRun,
  clientObservedTerminal,
  clientErrorBadge,
  nextToken,
  inFlightSubToken,
  inFlightAnswers
>>

TerminalStatuses == {"completed", "cancelled", "failed"}
AllRunStatuses == {"idle", "running"} \cup TerminalStatuses

TypeOK ==
  /\ runStatus \in [RunIds -> AllRunStatuses]
  /\ leaseAlive \in BOOLEAN
  /\ clientActiveRun \in (RunIds \cup {"none"})
  /\ clientObservedTerminal \subseteq RunIds
  /\ clientErrorBadge \in BOOLEAN
  /\ nextToken \in 0..MaxToken
  /\ inFlightSubToken \in 0..MaxToken
  /\ inFlightSubToken <= nextToken
  /\ \A ans \in inFlightAnswers :
       /\ ans[1] \in {"resume", "snapshot"}
       /\ ans[2] \in (RunIds \cup {"none"})
       /\ ans[3] \in ({"running", "none"} \cup TerminalStatuses)
       /\ ans[4] \in 1..MaxToken

Init ==
  /\ runStatus = [r \in RunIds |-> "idle"]
  /\ leaseAlive = FALSE
  /\ clientActiveRun = "none"
  /\ clientObservedTerminal = {}
  /\ clientErrorBadge = FALSE
  /\ nextToken = 0
  /\ inFlightSubToken = 0
  /\ inFlightAnswers = {}

\* Single active run claim per Thread (claimChatRun).
ClaimAndStartRun(r) ==
  /\ runStatus[r] = "idle"
  /\ \A other \in RunIds : runStatus[other] /= "running"
  /\ runStatus' = [runStatus EXCEPT ![r] = "running"]
  /\ leaseAlive' = TRUE
  /\ UNCHANGED <<clientActiveRun, clientObservedTerminal, clientErrorBadge, nextToken, inFlightSubToken, inFlightAnswers>>

\* Client receives chat.run.started for an active run.
ClientReceiveRunStarted(r) ==
  /\ runStatus[r] = "running"
  /\ clientActiveRun /= r
  /\ r \notin clientObservedTerminal
  /\ clientActiveRun' = r
  /\ clientErrorBadge' = IF EnableClearErrorOnActive THEN FALSE ELSE clientErrorBadge
  /\ UNCHANGED <<runStatus, leaseAlive, clientObservedTerminal, nextToken, inFlightSubToken, inFlightAnswers>>

\* ZombieSweeper refreshes active run heartbeats before checking stale threshold.
HeartbeatRefresh ==
  /\ \E r \in RunIds : runStatus[r] = "running"
  /\ leaseAlive' = TRUE
  /\ UNCHANGED <<runStatus, clientActiveRun, clientObservedTerminal, clientErrorBadge, nextToken, inFlightSubToken, inFlightAnswers>>

\* Crashed worker stops heartbeating and ZombieSweeper marks the run failed.
LeaseExpireAndSweep(r) ==
  /\ runStatus[r] = "running"
  /\ runStatus' = [runStatus EXCEPT ![r] = "failed"]
  /\ leaseAlive' = FALSE
  /\ UNCHANGED <<clientActiveRun, clientObservedTerminal, clientErrorBadge, nextToken, inFlightSubToken, inFlightAnswers>>

\* State-before-Broadcast settlement: DB transitions running -> terminal once.
FinishRun(r, term) ==
  /\ term \in TerminalStatuses
  /\ runStatus[r] = "running"
  /\ runStatus' = [runStatus EXCEPT ![r] = term]
  /\ leaseAlive' = FALSE
  /\ UNCHANGED <<clientActiveRun, clientObservedTerminal, clientErrorBadge, nextToken, inFlightSubToken, inFlightAnswers>>

\* Live terminal event on the active WebSocket connection (ordered after any
\* prior subscribe answer on the same connection).
ClientReceiveTerminalEvent(r) ==
  /\ runStatus[r] \in TerminalStatuses
  /\ clientActiveRun = r
  /\ inFlightSubToken = 0
  /\ clientActiveRun' = "none"
  /\ clientObservedTerminal' = clientObservedTerminal \cup {r}
  /\ clientErrorBadge' = (runStatus[r] = "failed")
  /\ UNCHANGED <<runStatus, leaseAlive, nextToken, inFlightSubToken, inFlightAnswers>>

\* Client initiates chat.subscribe (SessionResynchronizer.attach) and server
\* produces a resume (only if running) or snapshot (if terminal/idle) answer.
ClientStartSubscribe ==
  /\ inFlightSubToken = 0
  /\ nextToken < MaxToken
  /\ LET tok == nextToken + 1 IN
     /\ nextToken' = tok
     /\ inFlightSubToken' = tok
     /\ IF \E r \in RunIds : runStatus[r] = "running"
        THEN \E r \in RunIds :
               /\ runStatus[r] = "running"
               /\ inFlightAnswers' = inFlightAnswers \cup {<<"resume", r, "running", tok>>}
        ELSE IF \E r \in RunIds : runStatus[r] \in TerminalStatuses
             THEN \E r \in RunIds :
                    /\ runStatus[r] \in TerminalStatuses
                    /\ inFlightAnswers' = inFlightAnswers \cup {<<"snapshot", r, runStatus[r], tok>>}
             ELSE inFlightAnswers' = inFlightAnswers \cup {<<"snapshot", "none", "none", tok>>}
     /\ UNCHANGED <<runStatus, leaseAlive, clientActiveRun, clientObservedTerminal, clientErrorBadge>>

\* Reconnect / forget clears in-flight subscribe token while older answers may
\* still be in transit.
ClientDisconnectReset ==
  /\ inFlightSubToken > 0
  /\ inFlightSubToken' = 0
  /\ UNCHANGED <<runStatus, leaseAlive, clientActiveRun, clientObservedTerminal, clientErrorBadge, nextToken, inFlightAnswers>>

\* Client applies an arriving subscribe answer (SessionResynchronizer.take).
ClientApplySubscribeAnswer(ans) ==
  /\ ans \in inFlightAnswers
  /\ (~EnableSubscribeTokenFence \/ inFlightSubToken = ans[4])
  /\ inFlightAnswers' = inFlightAnswers \ {ans}
  /\ inFlightSubToken' = IF inFlightSubToken = ans[4] THEN 0 ELSE inFlightSubToken
  /\ IF ans[1] = "resume"
     THEN /\ clientActiveRun' = ans[2]
          /\ clientErrorBadge' = IF EnableClearErrorOnActive THEN FALSE ELSE clientErrorBadge
          /\ UNCHANGED clientObservedTerminal
     ELSE /\ clientActiveRun' = "none"
          /\ clientObservedTerminal' =
               IF ans[2] /= "none" /\ ans[3] \in TerminalStatuses
               THEN clientObservedTerminal \cup {ans[2]}
               ELSE clientObservedTerminal
          /\ clientErrorBadge' =
               IF clientActiveRun /= "none" /\ (ans[2] = "none" \/ ans[2] = clientActiveRun) /\ ans[3] = "failed"
               THEN TRUE
               ELSE clientErrorBadge
  /\ UNCHANGED <<runStatus, leaseAlive, nextToken>>

\* With token fencing enabled, stale subscribe answers are discarded by retire().
DropStaleSubscribeAnswer(ans) ==
  /\ ans \in inFlightAnswers
  /\ EnableSubscribeTokenFence
  /\ inFlightSubToken /= ans[4]
  /\ inFlightAnswers' = inFlightAnswers \ {ans}
  /\ UNCHANGED <<runStatus, leaseAlive, clientActiveRun, clientObservedTerminal, clientErrorBadge, nextToken, inFlightSubToken>>

Idle ==
  /\ \A r \in RunIds : runStatus[r] /= "running"
  /\ inFlightSubToken = 0
  /\ inFlightAnswers = {}
  /\ UNCHANGED vars

Next ==
  \/ \E r \in RunIds : ClaimAndStartRun(r)
  \/ \E r \in RunIds : ClientReceiveRunStarted(r)
  \/ HeartbeatRefresh
  \/ \E r \in RunIds : LeaseExpireAndSweep(r)
  \/ \E r \in RunIds, term \in TerminalStatuses : FinishRun(r, term)
  \/ \E r \in RunIds : ClientReceiveTerminalEvent(r)
  \/ ClientStartSubscribe
  \/ ClientDisconnectReset
  \/ \E ans \in inFlightAnswers : ClientApplySubscribeAnswer(ans)
  \/ \E ans \in inFlightAnswers : DropStaleSubscribeAnswer(ans)
  \/ Idle

Spec == Init /\ [][Next]_vars

SingleActiveRunPerSession ==
  \A r1, r2 \in RunIds :
    (runStatus[r1] = "running" /\ runStatus[r2] = "running") => r1 = r2

NoStaleErrorDuringActiveRun ==
  clientActiveRun /= "none" => ~clientErrorBadge

NoResurrectStoppedRun ==
  clientActiveRun /= "none" => clientActiveRun \notin clientObservedTerminal

====
