---- MODULE CoffeeLedger ----
\* The proposed /coffee design: one Durable Object instance ("coffee-ledger" on the
\* existing Counter class) owns every booking record. A slot is held BECAUSE a
\* booking on it is live; there is no separate held: key or per-slot claim to
\* keep in step. Each DO operation is one step here, since a DO runs one request
\* at a time and these handlers await only storage. Routes do one DO call, then
\* send mail in waitUntil from the DO's answer.
\*
\* Mutant names a planted defect, so each check is shown to be able to fail:
\*   "none"          the design as proposed
\*   "split"         a transition reads in one call and writes in another (today's KV)
\*   "capsOutside"   the daily cap is counted by the route before the DO call
\*   "noLapseCheck"  the ledger compares the stored status, so a lapsed request
\*                   still reads as pending
EXTENDS Naturals, FiniteSets

CONSTANTS Actors, Start, DailyLimit, Crashes, Mutant

Slots     == {"s1", "s2"}          \* both on one day, so DailyLimit counts across them
Bookings  == {"b1", "b2", "b3"}
AllActors == {"approve", "approve2", "decline", "resched", "resched2", "cancel", "book2", "book3"}
Statuses  == {"absent", "pending", "confirmed", "declined", "expired", "cancelled"}
Live(st)  == st \in {"pending", "confirmed"}
R(st, sl, sq) == [status |-> st, slot |-> sl, seq |-> sq]

VARIABLES book,    \* the ledger: one record per booking, inside the DO
          lapsed,  \* b1's pending window has passed (the DO compares created + TTL to now)
          mail,    \* what each guest has been told
          pc,
          won,     \* the DO's answer to each actor: did its operation change the ledger
          seen     \* the record an actor read, used only by the "split" mutant
vars == <<book, lapsed, mail, pc, won, seen>>

\* Derived, never stored: a booking blocks its slot and counts toward the cap.
Holds(b) == \/ book[b].status = "confirmed"
            \/ book[b].status = "pending" /\ ~(b = "b1" /\ lapsed)
OnDay    == {b \in Bookings : Holds(b)}

\* The status a read answers with (ledger.ts current): a pending request whose
\* window has passed reads as expired. Derived on every read and never written,
\* so nothing has to wake up at the TTL. Only b1's window can lapse.
StatusOf(bk, lp, b) == IF b = "b1" /\ lp /\ bk[b].status = "pending" THEN "expired" ELSE bk[b].status

Init ==
  /\ book   = [b \in Bookings |-> IF b = "b1" THEN R(Start, "s1", 0) ELSE R("absent", "s1", 0)]
  /\ lapsed = FALSE
  /\ mail   = [b \in Bookings |-> {}]
  /\ pc     = [a \in AllActors |-> IF a \in Actors THEN "start" ELSE "done"]
  /\ won    = [a \in AllActors |-> FALSE]
  /\ seen   = [a \in AllActors |-> R("absent", "s1", 0)]

Tell(b, m) == mail' = [mail EXCEPT ![b] = @ \union {m}]
Basis(a)   == IF Mutant = "split" THEN seen[a] ELSE book["b1"]
\* The status the ledger decides on: derived from the basis, or under
\* noLapseCheck the stored one.
Judged(a)  == IF Mutant = "noLapseCheck" THEN Basis(a).status
              ELSE StatusOf([book EXCEPT !["b1"] = Basis(a)], lapsed, "b1")

\* The route's first step. Under "split" it is a real read the write builds on later.
Read(a) ==
  /\ pc[a] = "start" /\ pc' = [pc EXCEPT ![a] = "commit"]
  /\ seen' = IF Mutant = "split" THEN [seen EXCEPT ![a] = book["b1"]] ELSE seen
  /\ UNCHANGED <<book, lapsed, mail, won>>

\* ---- ledger.transition(id, from, to): approve, decline, cancel ---------------
\* A lapsed pending request reads as expired, so neither approve nor decline can
\* move it (ledger.ts transition).
Transition(a, from, to) ==
  /\ pc[a] = "commit"
  /\ LET r  == Basis(a)
         ok == Judged(a) = from
     IN /\ won'  = [won EXCEPT ![a] = ok]
        /\ book' = IF ok THEN [book EXCEPT !["b1"] = [r EXCEPT !.status = to,
                                  !.seq = IF to = "cancelled" THEN @ + 1 ELSE @]]
                         ELSE book
  /\ pc' = [pc EXCEPT ![a] = "mail"]
  /\ UNCHANGED <<lapsed, mail, seen>>

\* ---- ledger.move(id, to): reschedule b1 onto s2 ---------------------------
\* Moving onto the slot it already has is a no-op the DO answers won = FALSE,
\* which is what makes a double submit harmless.
Move(a) ==
  /\ pc[a] = "commit"
  /\ LET r  == Basis(a)
         ok == /\ Live(Judged(a))
               /\ r.slot /= "s2"
               /\ ~\E x \in Bookings \ {"b1"} : book[x].slot = "s2" /\ Holds(x)
     IN /\ won'  = [won EXCEPT ![a] = ok]
        /\ book' = IF ok THEN [book EXCEPT !["b1"] = [r EXCEPT !.slot = "s2",
                                  !.seq = IF r.status = "confirmed" THEN @ + 1 ELSE @]]
                         ELSE book
  /\ pc' = [pc EXCEPT ![a] = "mail"]
  /\ UNCHANGED <<lapsed, mail, seen>>

\* ---- ledger.book(id, slot, caps) for a new guest ---------------------------
\* The route's availability read is the start step (/slots showed s open). The DO
\* re-checks the slot and the cap against the ledger and writes, or refuses
\* without writing anything.
BookStart(a, s) ==
  /\ pc[a] = "start" /\ ~\E x \in Bookings : book[x].slot = s /\ Holds(x)
  /\ pc' = [pc EXCEPT ![a] = "commit"]
  \* capsOutside: the route counts the cap here and trusts it at commit
  /\ won' = [won EXCEPT ![a] = Cardinality(OnDay) < DailyLimit]
  /\ UNCHANGED <<book, lapsed, mail, seen>>
BookCommit(a, b, s) ==
  /\ pc[a] = "commit"
  /\ LET capOk == IF Mutant = "capsOutside" THEN won[a] ELSE Cardinality(OnDay) < DailyLimit
         ok    == capOk /\ ~\E x \in Bookings \ {b} : book[x].slot = s /\ Holds(x)
     IN /\ won'  = [won EXCEPT ![a] = ok]
        /\ book' = IF ok THEN [book EXCEPT ![b] = R("pending", s, 0)] ELSE book
  /\ pc' = [pc EXCEPT ![a] = "mail"]
  /\ UNCHANGED <<lapsed, mail, seen>>

\* ---- the route's waitUntil: mail only on the DO's say-so -------------------
Mail(a, b, m) ==
  /\ pc[a] = "mail" /\ pc' = [pc EXCEPT ![a] = "done"]
  /\ IF won[a] /\ m /= "" THEN Tell(b, m) ELSE UNCHANGED mail
  /\ UNCHANGED <<book, lapsed, won, seen>>
UpdateMail(a) ==   \* a move mails only a confirmed booking, from the record as written
  Mail(a, "b1", IF book["b1"].status = "confirmed" THEN "update" ELSE "")

Tick == ~lapsed /\ lapsed' = TRUE /\ UNCHANGED <<book, mail, pc, won, seen>>

\* A request cut between its DO call and its waitUntil keeps the DO's commit but
\* drops the mail.
Crash ==
  /\ Crashes
  /\ \E a \in Actors :
       /\ pc[a] \in {"commit", "mail"}
       /\ pc' = [pc EXCEPT ![a] = "done"]
  /\ UNCHANGED <<book, lapsed, mail, won, seen>>

Do(a) == a \in Actors
Next ==
  \/ \E a \in Actors \ {"book2", "book3"} : Read(a)
  \/ \E a \in {"approve", "approve2"} : Do(a) /\ (Transition(a, "pending", "confirmed") \/ Mail(a, "b1", "invite"))
  \/ Do("decline") /\ (Transition("decline", "pending", "declined") \/ Mail("decline", "b1", "decline"))
  \/ Do("cancel")  /\ (Transition("cancel", "confirmed", "cancelled") \/ Mail("cancel", "b1", "cancel"))
  \/ \E a \in {"resched", "resched2"} : Do(a) /\ (Move(a) \/ UpdateMail(a))
  \/ Do("book2") /\ (BookStart("book2", "s1") \/ BookCommit("book2", "b2", "s1") \/ Mail("book2", "b2", "requested"))
  \/ Do("book3") /\ (BookStart("book3", "s2") \/ BookCommit("book3", "b3", "s2") \/ Mail("book3", "b3", "requested"))
  \/ Tick
  \/ Crash

Spec == Init /\ [][Next]_vars

\* ---- properties ---------------------------------------------------------------
TypeOK ==
  /\ \A b \in Bookings : book[b].status \in Statuses /\ book[b].slot \in Slots /\ book[b].seq \in 0..3
  /\ lapsed \in BOOLEAN

Quiet == \A a \in AllActors : pc[a] = "done"

\* Checked in EVERY state now, since the ledger never sits between stores.
OneHolderPerSlot == \A s \in Slots : Cardinality({b \in Bookings : Holds(b) /\ book[b].slot = s}) <= 1
CapHeld          == Cardinality(OnDay) <= DailyLimit
NoMixedSignals   == ~({"invite", "decline"} \subseteq mail["b1"])
TellsTheTruth ==
  Quiet => /\ ("decline" \in mail["b1"] => book["b1"].status = "declined")
           /\ ("invite" \in mail["b1"] /\ "cancel" \notin mail["b1"] => book["b1"].status = "confirmed")

\* Terminal statuses stay terminal, read the way the ledger reads them (before the
\* ledger, a reschedule could revive a declined booking).
ForwardOnly == [][\A b \in Bookings :
                    StatusOf(book, lapsed, b) \in {"declined", "expired", "cancelled"}
                      => StatusOf(book', lapsed', b) = StatusOf(book, lapsed, b)]_<<book, lapsed>>

\* The gap this design keeps: mail is at most once. A request cut after its
\* commit leaves a confirmed coffee whose guest was never invited, or a
\* cancelled one whose guest still holds the invite (TellsTheTruth under Crashes).
InviteDelivered == Quiet => (book["b1"].status = "confirmed" => "invite" \in mail["b1"])
====
