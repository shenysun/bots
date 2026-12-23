---- MODULE MachineBridge ----
\* Models Machine Bridge Connection Generation fencing, reconnect superseding,
\* delayed stale call results, in-flight call cancellation, and Tombstone
\* idempotent replay across server and Desktop Host.
\*
\* Anchors:
\*   - apps/server/src/ws/machine-registry.ts
\*   - apps/server/src/ws/machine-gateway.ts
\*   - apps/server/src/ws/machine-call-coordinator.ts
\*   - packages/client-core/src/machine-call-dispatcher.ts

EXTENDS Naturals

CONSTANTS
  MaxGen,
  CallIds,
  EnableGenerationFence,
  EnableTombstoneGuard

VARIABLES
  activeGen,
  nextGen,
  pendingCall,
  pendingGen,
  settledByGen,
  inFlightOnHost,
  tombstones,
  execCount,
  inFlightResults

vars == <<
  activeGen,
  nextGen,
  pendingCall,
  pendingGen,
  settledByGen,
  inFlightOnHost,
  tombstones,
  execCount,
  inFlightResults
>>

CallStates == {"none", "pending", "settled_ok", "aborted"}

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

\* Desktop Host connects (or reconnects), incrementing Connection Generation
\* monotonically and aborting pending server calls bound to the superseded gen.
Connect ==
  /\ nextGen < MaxGen
  /\ LET newGen == nextGen + 1 IN
     /\ nextGen' = newGen
     /\ activeGen' = newGen
     /\ pendingCall' = [c \in CallIds |->
          IF pendingCall[c] = "pending" /\ pendingGen[c] = activeGen
          THEN "aborted"
          ELSE pendingCall[c]]
     /\ UNCHANGED <<pendingGen, settledByGen, inFlightOnHost, tombstones, execCount, inFlightResults>>

\* Delayed close of an already-superseded socket is rejected by unregisterIfMatch.
SupersededSocketClose(g) ==
  /\ g \in 1..nextGen
  /\ g /= activeGen
  /\ UNCHANGED vars

\* Close of the currently active socket unregisters it and aborts its calls.
ActiveSocketClose ==
  /\ activeGen > 0
  /\ activeGen' = 0
  /\ pendingCall' = [c \in CallIds |->
       IF pendingCall[c] = "pending" /\ pendingGen[c] = activeGen
       THEN "aborted"
       ELSE pendingCall[c]]
  /\ UNCHANGED <<nextGen, pendingGen, settledByGen, inFlightOnHost, tombstones, execCount, inFlightResults>>

\* Server dispatches a call (fresh or retried after abort) on activeGen.
DispatchCall(c) ==
  /\ activeGen > 0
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
  /\ UNCHANGED <<activeGen, nextGen, settledByGen, tombstones>>

\* Desktop Host finishes executing an in-flight call and records its Tombstone.
HostFinishCall(c, g) ==
  /\ <<c, g>> \in inFlightOnHost
  /\ inFlightOnHost' = inFlightOnHost \ {<<c, g>>}
  /\ tombstones' = tombstones \cup {c}
  /\ inFlightResults' = inFlightResults \cup {<<c, g>>}
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen, execCount>>

\* Duplicate machine.call redelivery for an already-completed callId.
RedeliverCall(c) ==
  /\ activeGen > 0
  /\ c \in tombstones
  /\ \A g \in 1..MaxGen : <<c, g>> \notin inFlightOnHost
  /\ IF EnableTombstoneGuard
     THEN /\ inFlightResults' = inFlightResults \cup {<<c, activeGen>>}
          /\ UNCHANGED <<inFlightOnHost, execCount>>
     ELSE /\ execCount[c] < 2
          /\ inFlightOnHost' = inFlightOnHost \cup {<<c, activeGen>>}
          /\ execCount' = [execCount EXCEPT ![c] = @ + 1]
          /\ UNCHANGED inFlightResults
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen, tombstones>>

\* Server receives a machine.call.result frame for callId c with generation g.
ReceiveCallResult(c, g) ==
  /\ <<c, g>> \in inFlightResults
  /\ pendingCall[c] = "pending"
  /\ activeGen > 0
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
  /\ UNCHANGED <<activeGen, nextGen, pendingGen, inFlightOnHost, tombstones, execCount>>

\* Server discards a result frame when no matching pending call exists or host is offline.
DropUnmatchedResult(c, g) ==
  /\ <<c, g>> \in inFlightResults
  /\ (pendingCall[c] /= "pending" \/ activeGen = 0)
  /\ inFlightResults' = inFlightResults \ {<<c, g>>}
  /\ UNCHANGED <<activeGen, nextGen, pendingCall, pendingGen, settledByGen, inFlightOnHost, tombstones, execCount>>

Idle ==
  /\ activeGen = 0
  /\ nextGen = MaxGen
  /\ inFlightOnHost = {}
  /\ inFlightResults = {}
  /\ UNCHANGED vars

Next ==
  \/ Connect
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

====
