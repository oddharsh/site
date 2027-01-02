# Booking models

The two TLA+ models describe the /coffee booking design and do not run the
TypeScript implementation. A third, `ledger.tla.ts`, runs the real
`cal/src/ledger.ts` (see "Model of the code" below). CI exercises the implementation in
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
  90-day sweep. The model of the code covers the last two and the hold tail.
- The known gap: mail is sent at most once. A request cut after its ledger call
  keeps the change and drops the mail (`InviteDelivered` and `TellsTheTruth`
  under crashes).

## Model of the code

`ledger.tla.ts` imports `cal/src/ledger.ts` itself, and
[TLA-ts](https://tla-ts.com) transpiles both to TLA+ and checks them. Each
exported action is one ledger request (book, approve, decline, cancel, move)
or a jump in time, and the 4 invariants are `oneHolderPerSlot`, `capsHeld`,
`confirmedKept` and `forwardOnly`.

```bash
bun run model:check:code
```

`check-code.ts` asks Bun for the exact TLA-ts version pinned in that script,
or runs the binary in `TLA_TS`. It runs 4 configs of the real code, each
built so one guard alone protects its invariant, and plants one mutant per
config that removes that guard. A config passes only when its search finishes
with nothing left on the queue. CI runs it as `model check (ledger)` on pull
requests with `--since HEAD^1`, which skips the checker unless the diff
reaches `check-code.ts` or a file the model runs. `modelInputs()` walks that
list from the import graph, leaving out type-only imports, so
`cal/src/booking.ts` is not on it. The job can fail without failing the run.

- Bounds: 2 bookings, 2 slots, 4 points in time (an hour after day 1's slots,
  day 3, day 8 and day 100), a 7-day pending window and 14 days of lookahead.
- `sequence` is stored as 0. Every reschedule or cancel of a confirmed booking
  raises it, so it made the search endless: with it, each config passed 700k
  states without finishing (2026-12-18). No invariant reads it, so nothing here
  checks the RFC 5545 rule it carries.
- The sweep config needs slots on two days. `sweep()` runs only inside a
  booking that succeeds, so with overlapping slots the second booking was
  refused first and the sweep mutant never fired.

Measured 2026-12-18 on an M-series Mac under load, with 4 workers: 8 runs in
about 2 minutes, each real config 7 to 46 s. The distinct-state counts vary
between runs with 4 workers (week read 1,854, 1,860 and 1,918) and repeat
exactly with 1 worker (overlap 1,025, day 1,739, week 1,739), which took the
sweep config 276 s. Verdicts were the same every time.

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
