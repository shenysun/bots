---- MODULE MachineBridge ----
\* Models Machine Bridge Connection Generation fencing, reconnect superseding,
\* two-phase revokeMachine (releasingByKey + revokeEpoch) racing with split-phase
\* handleHello reconnection, delayed stale call results, in-flight call
\* cancellation, and Tombstone idempotent replay across server and Desktop Host.
\*
\* Anchors:
\*   - apps/server/src/ws/machine-registry.ts
\*   - apps/server/src/ws/machine-gateway.ts
\*   - apps/server/src/ws/machine-call-coordinator.ts
\*   - packages/client-core/src/machine-call-dispatcher.ts

EXTENDS Naturals

CONSTANTS
  MaxGen,
  MaxRevokes,
  CallIds,
  EnableGenerationFence,
  EnableTombstoneGuard,
  EnableReleaseFence

VARIABLES
  activeGen,
  nextGen,
  pendingCall,
  pendingGen,
  settledByGen,
  inFlightOnHost,
  tombstones,
  execCount,
  inFlightResults,
  releasingGen,
  revokeEpoch,
  helloStage,
  helloStartEpoch,
  resurrectedDuringOrAfterRevoke

vars == <<
  activeGen,
  nextGen,
  pendingCall,
  pendingGen,
  settledByGen,
  inFlightOnHost,
  tombstones,
  execCount,
  inFlightResults,
  releasingGen,
  revokeEpoch,
  helloStage,
  helloStartEpoch,
  resurrectedDuringOrAfterRevoke
>>

CallStates == {"none", "pending", "settled_ok", "aborted"}
HelloStages == {"idle", "waiting", "upserting"}

TypeOK ==
  /\ activeGen \in 0..MaxGen
  /\ nextGen \in 0..MaxGen
  /\ activeGen <= nextGen
  /\ pendingCall \in [CallIds -> CallStates]
  /\ pendingGen \in [CallIds -> 0..MaxGen]
  /\ settledByGen \in [CallIds -> 0..MaxGen]
  /\ inFlightOnHost \subseteq (CallIds \X (1..MaxGen))
  /\ tombstones \subseteq CallIds
  /\ execCount \in [CallIds -> 0..2]
  /\ inFlightResults \subseteq (CallIds \X (1..MaxGen))
  /\ releasingGen \in 0..MaxGen
  /\ revokeEpoch \in 0..MaxRevokes
  /\ helloStage \in HelloStages
  /\ helloStartEpoch \in 0..MaxRevokes
  /\ resurrectedDuringOrAfterRevoke \in BOOLEAN

Init ==
  /\ activeGen = 0
  /\ nextGen = 0
  /\ pendingCall = [c \in CallIds |-> "none"]
  /\ pendingGen = [c \in CallIds |-> 0]
  /\ settledByGen = [c \in CallIds |-> 0]
  /\ inFlightOnHost = {}
  /\ tombstones = {}
  /\ execCount = [c \in CallIds |-> 0]
  /\ inFlightResults = {}
  /\ releasingGen = 0
  /\ revokeEpoch = 0
  /\ helloStage = "idle"
  /\ helloStartEpoch = 0
  /\ resurrectedDuringOrAfterRevoke = FALSE

\* Desktop Host connects (or reconnects) without async interleaving,
\* incrementing Connection Generation monotonically and aborting pending
\* server calls bound to the superseded gen.
Connect ==
  /\ releasingGen = 0
  /\ helloStage = "idle"
  /\ nextGen < MaxGen
  /\ LET newGen == nextGen + 1 IN
     /\ nextGen' = newGen
     /\ activeGen' = newGen
     /\ pendingCall' = [c \in CallIds |->
          IF pendingCall[c] = "pending" /\ pendingGen[c] = activeGen
          THEN "aborted"
          ELSE pendingCall[c]]
     /\ UNCHANGED <<pendingGen, settledByGen, inFlightOnHost, tombstones,
                    execCount, inFlightResults, releasingGen, revokeEpoch,
                    helloStage, helloStartEpoch, resurrectedDuringOrAfterRevoke>>

\* Split-phase handleHello: moves to waiting when a release is active and
\* EnableReleaseFence is TRUE, or directly to upserting capturing revokeEpoch.
HelloStart ==
  /\ helloStage = "idle"
  /\ nextGen < MaxGen
  /\ IF releasingGen > 0 /\ EnableReleaseFence
     THEN /\ helloStage' = "waiting"
          /\ UNCHANGED helloStartEpoch
     ELSE /\ helloStage' = "upserting"
          /\ helloStartEpoch' = revokeEpoch
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen,
                 inFlightOnHost, tombstones, execCount, inFlightResults,
                 releasingGen, revokeEpoch, resurrectedDuringOrAfterRevoke>>

\* waitForRelease settles (releasingGen = 0), captures revokeEpochBefore,
\* and begins async upsertDesktopHost.
HelloResumeFromWait ==
  /\ helloStage = "waiting"
  /\ releasingGen = 0
  /\ helloStage' = "upserting"
  /\ helloStartEpoch' = revokeEpoch
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen,
                 inFlightOnHost, tombstones, execCount, inFlightResults,
                 releasingGen, revokeEpoch, resurrectedDuringOrAfterRevoke>>

\* Async upsertDesktopHost completes and runs the post-upsert epoch/release
\* fence before registering the connection.
HelloFinishRegister ==
  /\ helloStage = "upserting"
  /\ LET raced == (releasingGen > 0 \/ revokeEpoch /= helloStartEpoch) IN
     IF raced /\ EnableReleaseFence
     THEN /\ helloStage' = "idle"
          /\ helloStartEpoch' = 0
          /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen,
                         inFlightOnHost, tombstones, execCount, inFlightResults,
                         releasingGen, revokeEpoch, resurrectedDuringOrAfterRevoke>>
     ELSE /\ nextGen < MaxGen
          /\ LET newGen == nextGen + 1 IN
             /\ nextGen' = newGen
             /\ activeGen' = newGen
             /\ helloStage' = "idle"
             /\ helloStartEpoch' = 0
             /\ pendingCall' = [c \in CallIds |->
                  IF pendingCall[c] = "pending" /\ pendingGen[c] = activeGen
                  THEN "aborted"
                  ELSE pendingCall[c]]
             /\ resurrectedDuringOrAfterRevoke' =
                  (resurrectedDuringOrAfterRevoke \/ raced)
             /\ UNCHANGED <<pendingGen, settledByGen, inFlightOnHost, tombstones,
                            execCount, inFlightResults, releasingGen, revokeEpoch>>

\* Connecting socket disconnects before registration completes.
HelloDisconnect ==
  /\ helloStage \in {"waiting", "upserting"}
  /\ helloStage' = "idle"
  /\ helloStartEpoch' = 0
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen,
                 inFlightOnHost, tombstones, execCount, inFlightResults,
                 releasingGen, revokeEpoch, resurrectedDuringOrAfterRevoke>>

\* Two-phase revokeMachine phase 1: always increments revokeEpoch (even when
\* offline, activeGen = 0), enters releasing state when activeGen > 0, and
\* aborts pending calls bound to activeGen.
BeginRevoke ==
  /\ releasingGen = 0
  /\ revokeEpoch < MaxRevokes
  /\ revokeEpoch' = revokeEpoch + 1
  /\ releasingGen' = activeGen
  /\ pendingCall' = [c \in CallIds |->
       IF activeGen > 0 /\ pendingCall[c] = "pending" /\ pendingGen[c] = activeGen
       THEN "aborted"
       ELSE pendingCall[c]]
  /\ UNCHANGED <<activeGen, nextGen, pendingGen, settledByGen, inFlightOnHost,
                 tombstones, execCount, inFlightResults, helloStage,
                 helloStartEpoch, resurrectedDuringOrAfterRevoke>>

\* Socket close event arriving while releasingByKey is active: unregisterIfMatch
\* returns false without mutating registry state.
SocketCloseDuringRevoke ==
  /\ releasingGen > 0
  /\ UNCHANGED vars

\* Two-phase revokeMachine phase 2 (finally): clears releasing state and
\* deletes active connection only if reference still matches releasingGen.
FinishRevoke ==
  /\ releasingGen > 0
  /\ releasingGen' = 0
  /\ activeGen' = IF activeGen = releasingGen THEN 0 ELSE activeGen
  /\ UNCHANGED <<nextGen, pendingCall, pendingGen, settledByGen, inFlightOnHost,
                 tombstones, execCount, inFlightResults, revokeEpoch,
                 helloStage, helloStartEpoch, resurrectedDuringOrAfterRevoke>>

\* Delayed close of an already-superseded socket is rejected by unregisterIfMatch.
SupersededSocketClose(g) ==
  /\ g \in 1..nextGen
  /\ g /= activeGen
  /\ UNCHANGED vars

\* Close of the currently active socket unregisters it and aborts its calls.
ActiveSocketClose ==
  /\ activeGen > 0
  /\ releasingGen = 0
  /\ activeGen' = 0
  /\ pendingCall' = [c \in CallIds |->
       IF pendingCall[c] = "pending" /\ pendingGen[c] = activeGen
       THEN "aborted"
       ELSE pendingCall[c]]
  /\ UNCHANGED <<nextGen, pendingGen, settledByGen, inFlightOnHost, tombstones,
                 execCount, inFlightResults, releasingGen, revokeEpoch,
                 helloStage, helloStartEpoch, resurrectedDuringOrAfterRevoke>>

\* Server dispatches a call (fresh or retried after abort) on activeGen.
DispatchCall(c) ==
  /\ activeGen > 0
  /\ releasingGen = 0
  /\ pendingCall[c] \in {"none", "aborted"}
  /\ pendingCall' = [pendingCall EXCEPT ![c] = "pending"]
  /\ pendingGen' = [pendingGen EXCEPT ![c] = activeGen]
  /\ IF c \in tombstones /\ EnableTombstoneGuard
     THEN /\ inFlightResults' = inFlightResults \cup {<<c, activeGen>>}
          /\ UNCHANGED <<inFlightOnHost, execCount>>
     ELSE IF (\E g \in 1..MaxGen : <<c, g>> \in inFlightOnHost) /\ EnableTombstoneGuard
          THEN UNCHANGED <<inFlightOnHost, execCount, inFlightResults>>
          ELSE /\ execCount[c] < 2
               /\ <<c, activeGen>> \notin inFlightOnHost
               /\ inFlightOnHost' = inFlightOnHost \cup {<<c, activeGen>>}
               /\ execCount' = [execCount EXCEPT ![c] = @ + 1]
               /\ UNCHANGED inFlightResults
  /\ UNCHANGED <<activeGen, nextGen, settledByGen, tombstones, releasingGen,
                 revokeEpoch, helloStage, helloStartEpoch,
                 resurrectedDuringOrAfterRevoke>>

\* Desktop Host finishes executing an in-flight call and records its Tombstone.
HostFinishCall(c, g) ==
  /\ <<c, g>> \in inFlightOnHost
  /\ inFlightOnHost' = inFlightOnHost \ {<<c, g>>}
  /\ tombstones' = tombstones \cup {c}
  /\ inFlightResults' = inFlightResults \cup {<<c, g>>}
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen,
                 execCount, releasingGen, revokeEpoch, helloStage,
                 helloStartEpoch, resurrectedDuringOrAfterRevoke>>

\* Duplicate machine.call redelivery for an already-completed callId.
RedeliverCall(c) ==
  /\ activeGen > 0
  /\ releasingGen = 0
  /\ c \in tombstones
  /\ \A g \in 1..MaxGen : <<c, g>> \notin inFlightOnHost
  /\ IF EnableTombstoneGuard
     THEN /\ inFlightResults' = inFlightResults \cup {<<c, activeGen>>}
          /\ UNCHANGED <<inFlightOnHost, execCount>>
     ELSE /\ execCount[c] < 2
          /\ inFlightOnHost' = inFlightOnHost \cup {<<c, activeGen>>}
          /\ execCount' = [execCount EXCEPT ![c] = @ + 1]
          /\ UNCHANGED inFlightResults
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen,
                 tombstones, releasingGen, revokeEpoch, helloStage,
                 helloStartEpoch, resurrectedDuringOrAfterRevoke>>

\* Server receives a machine.call.result frame for callId c with generation g.
ReceiveCallResult(c, g) ==
  /\ <<c, g>> \in inFlightResults
  /\ pendingCall[c] = "pending"
  /\ activeGen > 0
  /\ releasingGen = 0
  /\ IF EnableGenerationFence
     THEN IF g = activeGen /\ g = pendingGen[c]
          THEN /\ pendingCall' = [pendingCall EXCEPT ![c] = "settled_ok"]
               /\ settledByGen' = [settledByGen EXCEPT ![c] = g]
               /\ inFlightResults' = inFlightResults \ {<<c, g>>}
          ELSE /\ inFlightResults' = inFlightResults \ {<<c, g>>}
               /\ UNCHANGED <<pendingCall, settledByGen>>
     ELSE /\ pendingCall' = [pendingCall EXCEPT ![c] = "settled_ok"]
          /\ settledByGen' = [settledByGen EXCEPT ![c] = g]
          /\ inFlightResults' = inFlightResults \ {<<c, g>>}
  /\ UNCHANGED <<activeGen, nextGen, pendingGen, inFlightOnHost, tombstones,
                 execCount, releasingGen, revokeEpoch, helloStage,
                 helloStartEpoch, resurrectedDuringOrAfterRevoke>>

\* Server discards a result frame when no matching pending call exists,
\* host is offline, or host is currently releasing.
DropUnmatchedResult(c, g) ==
  /\ <<c, g>> \in inFlightResults
  /\ (pendingCall[c] /= "pending" \/ activeGen = 0 \/ releasingGen > 0)
  /\ inFlightResults' = inFlightResults \ {<<c, g>>}
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen,
                 inFlightOnHost, tombstones, execCount, releasingGen,
                 revokeEpoch, helloStage, helloStartEpoch,
                 resurrectedDuringOrAfterRevoke>>

Idle ==
  /\ activeGen = 0
  /\ nextGen = MaxGen
  /\ releasingGen = 0
  /\ revokeEpoch = MaxRevokes
  /\ helloStage = "idle"
  /\ inFlightOnHost = {}
  /\ inFlightResults = {}
  /\ UNCHANGED vars

Next ==
  \/ Connect
  \/ HelloStart
  \/ HelloResumeFromWait
  \/ HelloFinishRegister
  \/ HelloDisconnect
  \/ BeginRevoke
  \/ SocketCloseDuringRevoke
  \/ FinishRevoke
  \/ ActiveSocketClose
  \/ \E g \in 1..MaxGen : SupersededSocketClose(g)
  \/ \E c \in CallIds : DispatchCall(c)
  \/ \E c \in CallIds : RedeliverCall(c)
  \/ \E c \in CallIds, g \in 1..MaxGen : HostFinishCall(c, g)
  \/ \E c \in CallIds, g \in 1..MaxGen : ReceiveCallResult(c, g)
  \/ \E c \in CallIds, g \in 1..MaxGen : DropUnmatchedResult(c, g)
  \/ Idle

Spec == Init /\ [][Next]_vars

NoStaleGenerationSettlement ==
  \A c \in CallIds :
    pendingCall[c] = "settled_ok" => settledByGen[c] = pendingGen[c]

AtMostOnceSideEffect ==
  \A c \in CallIds : execCount[c] <= 1

SupersededClosePreservesActiveConn ==
  activeGen \in {0, nextGen}

NoRevokedHostResurrection ==
  ~resurrectedDuringOrAfterRevoke

NoRegisterDuringRelease ==
  releasingGen > 0 => activeGen = releasingGen

====
