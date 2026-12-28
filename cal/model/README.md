# Booking models

The two TLA+ models describe the /coffee booking design. They do not run
the TypeScript implementation. CI exercises the implementation in
`cal/test/`, including the ledger properties and concurrent decisions.
Run the models when changing the design or reproducing a counterexample.

- `CoffeeLedger.tla` is the design `cal/src/ledger.ts` implements: one Durable
  Object instance owns every booking, and a slot is held because a live booking
  sits on it. A pending request past its window reads as expired, derived on
  every read and never written (`StatusOf`, `ledger.ts current`), so no actor
  expires it.
- `Coffee.tla` is the design before it, as `cal/src` ran at `19665e4c`
  (2026-11-28). It is kept as the record of the findings below.

```bash
bun run model:check
bun cal/model/check.ts --full
```

`check.ts` asks Bun for the exact [everystate](https://github.com/mattzcarey/everystate)
version pinned in that script. The first run needs registry access. To run
offline with a local checker, set `EVERYSTATE` to its executable path.
The historical findings below used 0.4.1.

Measured 2026-12-01 on an M-series Mac under a load average of 24 to 33: the
default run took a median 6.4 s through that launcher (5.6 to 12.1 s, 5 runs)
and 4.6 s on the native binary it starts (3.5 to 7.0 s), since the launcher
adds node's startup to each of the 15 runs. `--full` adds all 8 actors with
crashes (3.7M states in the largest run) and took 45 s.

## What each action stands for

| Model action | Code |
|---|---|
| `Transition(a, "pending", "confirmed")` | `route_approve` → `decide` → `ledger.ts transition` |
| `Transition(a, "pending", "declined")` | `route_decline` |
| `Transition("cancel", ...)` | `route_cancel_apply` |
| `Move` | `route_reschedule_save` → `ledger.ts reschedule` |
| `BookStart`, `BookCommit` | `route_book`: the `/slots` read, then `ledger.ts book` |
| `Mail` | the route's `ctx.waitUntil(mail...)` after the ledger answers |
| `Crash` | a client disconnect cancelling the handler |
| `Holds` | `ledger.ts holds` |
| `StatusOf` | `ledger.ts current`, applied by every read |

Each DO operation is one step because the Counter handler awaits only storage
between its first read and its last write (`counter/src/counter.ts`). A change
that awaits anything else inside a ledger operation breaks that, and the
`split` mutant shows what follows.

## Bounds and what is left out

- 3 bookings, 2 slots on one day, the daily cap at 1 or 2.
- Time is one flag: b1's pending window has lapsed or not. The other way a
  pending request stops holding (its slot ended a day ago, `ledger.ts`
  `HOLD_TAIL_MS`) isn't modelled.
- Left out: KV's cross-region lag (it only widened the old windows), the
  calendar feed, the weekly cap (the same code path as the daily one), and the
  90-day sweep.
- The known gap: mail is sent at most once. A request cut after its ledger call
  keeps the change and drops the mail (`InviteDelivered` and `TellsTheTruth`
  under crashes).

## Findings against the design before the ledger

Each is a run in `check.ts` that must still fail on `Coffee.tla`. Findings 1
and 2 were also replayed against the real code with a KV proxy that forced the
interleaving, 10 runs out of 10; without the forced interleaving, neither
outcome happened.

1. An approve and a decline both inside `setStatus`'s get-put gap: the guest
   got an invite and a decline, the decline freed the slot, and a second guest
   could book the confirmed half hour.
2. An expiry step retried after `releaseSlot` threw found the booking already
   expired and released nothing; the slot stayed claimed and hidden until it
   passed.
3. A reschedule writing back a whole record a decline had already retired
   brought the booking back as pending on the new slot.
4. A double-submitted reschedule took the slot it had just moved into for its
   old one and released it.
5. A request cut between its steps left a Durable Object claim with no hold:
   the slot looked free and refused every booking.
6. An approve and the expiry timer racing: an invite went out and the slot was
   freed.

A seventh came from reading the design rather than the model: the daily cap
was counted from a KV list, so two guests on different slots each passed a
cap of one. `CapHeld` and the `capsOutside` mutant cover it.

Findings 2 and 6 involve the expiry Workflow, which the ledger design no longer
has: `Coffee.tla` keeps its `expire` actor because it models the code as it
ran then.

Last confirmed against the code on 2026-12-01, in the change that deleted
`BookingWorkflow` and derived expiry on read.
