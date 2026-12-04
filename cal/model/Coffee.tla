---- MODULE Coffee ----
\* The /coffee booking flow BEFORE the ledger, as cal/src ran it at commit
\* 19665e4c (2026-11-28). Kept as the record of what the ledger fixed: every
\* finding in README.md is a violation here, and check.ts asserts each still is,
\* so a model edit that hides one fails the check.
\*
\* Stores (each a separate system with its own atomicity):
\*   rec[b]    KV  booking:<id>  whole-record put, last writer wins   (cal/src/booking.ts putBooking)
\*   held[s]   KV  held:<s:e>    put = booking id, delete is UNCONDITIONAL (booking.ts holdSlot/releaseSlot)
\*   claim[s]  DO  reservation   claim/drop are atomic and id-checked  (cal/src/reservation.ts)
\*   mail[b]   what the guest of b has been told (email.ts, sent in waitUntil)
\*
\* Booking b1 starts pending on slot s1 (route_book already ran to completion).
\* Each actor below is one request or workflow step acting on it. A KV get followed
\* by a KV put is two steps, because KV has no compare-and-set (booking.ts:80-85).
EXTENDS Naturals, FiniteSets

CONSTANTS Actors,   \* subset of AllActors to run in this configuration
          Crashes,  \* TRUE: a request can stop between any two steps (client disconnect)
          Start,    \* b1's status when the model begins: "pending" or "confirmed"
          Cas,      \* TRUE: each record write is a compare-and-set against the live
                    \* record (what D1 UPDATE ... WHERE, or the DO, would give)
          MoveGuard \* TRUE: setSchedule refuses a move whose current slot is already the target

Slots     == {"s1", "s2"}
Bookings  == {"b1", "b2", "b3"}
None      == "none"
AllActors == {"approve", "approve2", "decline", "expire", "resched", "resched2", "cancel", "book2", "book3"}
Statuses  == {"absent", "pending", "confirmed", "declined", "expired", "cancelled"}
Live(st)  == st \in {"pending", "confirmed"}
R(st, sl, sq) == [status |-> st, slot |-> sl, seq |-> sq]

VARIABLES rec, held, claim, mail, pc, snap
vars == <<rec, held, claim, mail, pc, snap>>

Init ==
  /\ rec   = [b \in Bookings |-> IF b = "b1" THEN R(Start, "s1", 0) ELSE R("absent", "s1", 0)]
  /\ held  = [s \in Slots |-> IF s = "s1" THEN "b1" ELSE None]
  /\ claim = [s \in Slots |-> IF s = "s1" THEN "b1" ELSE None]
  /\ mail  = [b \in Bookings |-> {}]
  /\ pc    = [a \in AllActors |-> IF a \in Actors THEN "start" ELSE "done"]
  /\ snap  = [a \in AllActors |-> [r |-> R("absent", "s1", 0), took |-> FALSE]]

Go(a, from, to) == pc[a] = from /\ pc' = [pc EXCEPT ![a] = to]
Snap(a)         == snap' = [snap EXCEPT ![a].r = rec["b1"]]
Put1(r)         == rec' = [rec EXCEPT !["b1"] = r]
DropClaim(s, b) == claim' = [claim EXCEPT ![s] = IF claim[s] = b THEN None ELSE claim[s]]
Tell(b, m)      == mail' = [mail EXCEPT ![b] = @ \union {m}]

\* Without Cas, a write goes ahead on the snapshot this actor read. With it, the
\* write re-checks the live record and builds on it, or loses.
Fresh(a)     == IF Cas THEN rec["b1"] ELSE snap[a].r
Won(ok)      == (~Cas /\ ok /= {}) \/ rec["b1"].status \in ok
Step(a, ok, r, win, lose) ==
  /\ IF Won(ok) THEN Put1(r) /\ pc' = [pc EXCEPT ![a] = win]
                ELSE UNCHANGED rec /\ pc' = [pc EXCEPT ![a] = lose]
  /\ snap' = [snap EXCEPT ![a].r = Fresh(a)]

\* ---- route_approve (index.ts:323) via setStatus pending -> confirmed --------
Approve(a) ==
  \/ /\ Go(a, "start", "write") /\ rec["b1"].status = "pending" /\ Snap(a)
     /\ UNCHANGED <<rec, held, claim, mail>>
  \/ /\ pc[a] = "start" /\ rec["b1"].status /= "pending" /\ pc' = [pc EXCEPT ![a] = "done"]
     /\ UNCHANGED <<rec, held, claim, mail, snap>>
  \/ /\ pc[a] = "write" /\ Step(a, {"pending"}, [Fresh(a) EXCEPT !.status = "confirmed"], "mail", "done")
     /\ UNCHANGED <<held, claim, mail>>
  \/ /\ Go(a, "mail", "done") /\ Tell("b1", "invite")
     /\ UNCHANGED <<rec, held, claim, snap>>

\* ---- route_decline (index.ts:553) and expireIfStillPending (workflow.ts:62) --
\* Same shape: setStatus pending -> to, then releaseSlot, then releaseSlotClaim,
\* each on the slot the record held when THIS actor read it.
Retire(a, to, notice) ==
  \/ /\ Go(a, "start", "write") /\ rec["b1"].status = "pending" /\ Snap(a)
     /\ UNCHANGED <<rec, held, claim, mail>>
  \/ /\ pc[a] = "start" /\ rec["b1"].status /= "pending" /\ pc' = [pc EXCEPT ![a] = "done"]
     /\ UNCHANGED <<rec, held, claim, mail, snap>>
  \/ /\ pc[a] = "write" /\ Step(a, {"pending"}, [Fresh(a) EXCEPT !.status = to], "relHeld", "done")
     /\ UNCHANGED <<held, claim, mail>>
  \/ /\ Go(a, "relHeld", "relClaim") /\ held' = [held EXCEPT ![snap[a].r.slot] = None]
     /\ UNCHANGED <<rec, claim, mail, snap>>
  \/ /\ Go(a, "relClaim", "mail") /\ DropClaim(snap[a].r.slot, "b1")
     /\ UNCHANGED <<rec, held, mail, snap>>
  \/ /\ Go(a, "mail", "done") /\ (IF notice = None THEN UNCHANGED mail ELSE Tell("b1", notice))
     /\ UNCHANGED <<rec, held, claim, snap>>

\* ---- route_reschedule_save (index.ts:463), moving b1 to s2 -----------------
Resched(a) ==
  \/ /\ Go(a, "start", "reserve") /\ Live(rec["b1"].status) /\ held["s2"] = None
     /\ UNCHANGED <<rec, held, claim, mail, snap>>
  \/ /\ pc[a] = "start" /\ ~(Live(rec["b1"].status) /\ held["s2"] = None)
     /\ pc' = [pc EXCEPT ![a] = "done"] /\ UNCHANGED <<rec, held, claim, mail, snap>>
  \/ /\ pc[a] = "reserve"
     /\ IF claim["s2"] \in {None, "b1"}
          THEN claim' = [claim EXCEPT !["s2"] = "b1"] /\ pc' = [pc EXCEPT ![a] = "hold"]
          ELSE UNCHANGED claim /\ pc' = [pc EXCEPT ![a] = "done"]
     \* took: this request made the claim, rather than finding it already b1's
     /\ snap' = [snap EXCEPT ![a].took = (claim["s2"] = None)]
     /\ UNCHANGED <<rec, held, mail>>
  \/ /\ Go(a, "hold", "read") /\ held' = [held EXCEPT !["s2"] = "b1"]
     /\ UNCHANGED <<rec, claim, mail, snap>>
  \* setSchedule: get, then isLive check, then put
  \/ /\ pc[a] = "read" /\ Snap(a)
     /\ pc' = [pc EXCEPT ![a] = IF Live(rec["b1"].status) THEN "write" ELSE "undoHeld"]
     /\ UNCHANGED <<rec, held, claim, mail>>
  \/ /\ pc[a] = "write"
     /\ Step(a, IF MoveGuard /\ Fresh(a).slot = "s2" THEN {} ELSE {"pending", "confirmed"},
             [Fresh(a) EXCEPT !.slot = "s2",
                              !.seq = IF Fresh(a).status = "confirmed" THEN @ + 1 ELSE @],
             "relHeld", "undoHeld")
     /\ UNCHANGED <<held, claim, mail>>
  \/ /\ Go(a, "relHeld", "relClaim") /\ held' = [held EXCEPT ![snap[a].r.slot] = None]
     /\ UNCHANGED <<rec, claim, mail, snap>>
  \/ /\ Go(a, "relClaim", "mail") /\ DropClaim(snap[a].r.slot, "b1")
     /\ UNCHANGED <<rec, held, mail, snap>>
  \/ /\ Go(a, "mail", "done")
     /\ (IF snap[a].r.status = "confirmed" THEN Tell("b1", "update") ELSE UNCHANGED mail)
     /\ UNCHANGED <<rec, held, claim, snap>>
  \* With MoveGuard, undo gives back only what this request took itself.
  \/ /\ Go(a, "undoHeld", "undoClaim")
     /\ held' = IF MoveGuard /\ ~snap[a].took THEN held ELSE [held EXCEPT !["s2"] = None]
     /\ UNCHANGED <<rec, claim, mail, snap>>
  \/ /\ Go(a, "undoClaim", "done")
     /\ IF MoveGuard /\ ~snap[a].took THEN UNCHANGED claim ELSE DropClaim("s2", "b1")
     /\ UNCHANGED <<rec, held, mail, snap>>

\* ---- route_cancel_apply (index.ts:524) via cancelBooking -------------------
Cancel(a) ==
  \/ /\ Go(a, "start", "write") /\ rec["b1"].status = "confirmed" /\ Snap(a)
     /\ UNCHANGED <<rec, held, claim, mail>>
  \/ /\ pc[a] = "start" /\ rec["b1"].status /= "confirmed" /\ pc' = [pc EXCEPT ![a] = "done"]
     /\ UNCHANGED <<rec, held, claim, mail, snap>>
  \/ /\ pc[a] = "write"
     /\ Step(a, {"confirmed"}, [Fresh(a) EXCEPT !.status = "cancelled", !.seq = @ + 1], "relHeld", "done")
     /\ UNCHANGED <<held, claim, mail>>
  \/ /\ Go(a, "relHeld", "relClaim") /\ held' = [held EXCEPT ![snap[a].r.slot] = None]
     /\ UNCHANGED <<rec, claim, mail, snap>>
  \/ /\ Go(a, "relClaim", "mail") /\ DropClaim(snap[a].r.slot, "b1")
     /\ UNCHANGED <<rec, held, mail, snap>>
  \/ /\ Go(a, "mail", "done") /\ Tell("b1", "cancel")
     /\ UNCHANGED <<rec, held, claim, snap>>

\* ---- route_book (index.ts:242) for a new guest b on slot s -----------------
\* Starts only when /slots shows s free, which it reads from the held: keys.
Book(a, b, s) ==
  \/ /\ Go(a, "start", "reserve") /\ held[s] = None
     /\ rec' = [rec EXCEPT ![b] = R("pending", s, 0)]   \* createBooking
     /\ UNCHANGED <<held, claim, mail, snap>>
  \/ /\ pc[a] = "reserve"
     /\ IF claim[s] \in {None, b}
          THEN claim' = [claim EXCEPT ![s] = b] /\ pc' = [pc EXCEPT ![a] = "hold"]
               /\ UNCHANGED rec
          ELSE UNCHANGED claim /\ pc' = [pc EXCEPT ![a] = "done"]
               /\ rec' = [rec EXCEPT ![b].status = "expired"]
     /\ UNCHANGED <<held, mail, snap>>
  \* holdSlot, then sendApprovalRequest in waitUntil: from here the host can act on b.
  \/ /\ Go(a, "hold", "done") /\ held' = [held EXCEPT ![s] = b] /\ Tell(b, "requested")
     /\ UNCHANGED <<rec, claim, snap>>

\* A request handler cancelled by a client disconnect stops where it is. The
\* expiry runs in a Workflow step.do, which RETRIES from the top of the step.
Crash ==
  /\ Crashes
  /\ \E a \in Actors :
       /\ pc[a] \notin {"start", "done", "mail"}   \* mail runs in waitUntil
       /\ pc' = [pc EXCEPT ![a] = IF a = "expire" THEN "start" ELSE "done"]
  /\ UNCHANGED <<rec, held, claim, mail, snap>>

Next ==
  \/ \E a \in {"approve", "approve2"} \cap Actors : Approve(a)
  \/ ("decline" \in Actors /\ Retire("decline", "declined", "decline"))
  \/ ("expire"  \in Actors /\ Retire("expire", "expired", None))
  \/ \E a \in {"resched", "resched2"} \cap Actors : Resched(a)
  \/ ("cancel"  \in Actors /\ Cancel("cancel"))
  \/ ("book2"   \in Actors /\ Book("book2", "b2", "s1"))
  \/ ("book3"   \in Actors /\ Book("book3", "b3", "s2"))
  \/ Crash

Spec == Init /\ [][Next]_vars

\* ---- properties -------------------------------------------------------------
TypeOK ==
  /\ \A b \in Bookings : rec[b].status \in Statuses /\ rec[b].slot \in Slots /\ rec[b].seq \in 0..3
  /\ \A s \in Slots : held[s] \in Bookings \union {None} /\ claim[s] \in Bookings \union {None}

Quiet == \A a \in AllActors : pc[a] = "done"

\* The guest of b1 is never told both "you're on" and "no".
NoMixedSignals == ~({"invite", "decline"} \subseteq mail["b1"])

\* What the guest was told agrees with the record once everyone is done.
TellsTheTruth ==
  Quiet => /\ ("decline" \in mail["b1"] => rec["b1"].status = "declined")
           /\ ("invite" \in mail["b1"] /\ "cancel" \notin mail["b1"]
                 => rec["b1"].status = "confirmed")

\* At rest, two live bookings the host was asked about never share a half hour.
\* (A pending record whose request was cut off before its claim is junk the 90-day
\* TTL clears; NoLeakedClaim covers the claim side of that.)
Asked(b) == b = "b1" \/ "requested" \in mail[b]
NoDoubleBooking ==
  Quiet => \A x, y \in Bookings :
    (x /= y /\ Asked(x) /\ Asked(y) /\ Live(rec[x].status) /\ Live(rec[y].status)) => rec[x].slot /= rec[y].slot

\* At rest, a live booking holds its slot in both stores, so /slots hides it
\* and the Durable Object refuses everyone else.
LiveOwnsSlot ==
  Quiet => \A b \in Bookings :
             Live(rec[b].status) => held[rec[b].slot] = b /\ claim[rec[b].slot] = b

\* At rest, nothing blocks a slot on behalf of a booking that isn't live there.
NoLeakedClaim ==
  Quiet => \A s \in Slots :
             claim[s] /= None => Live(rec[claim[s]].status) /\ rec[claim[s]].slot = s
NoLeakedHold ==
  Quiet => \A s \in Slots :
             held[s] /= None => Live(rec[held[s]].status) /\ rec[held[s]].slot = s
====
